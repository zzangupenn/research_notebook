import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { startNotebook } from '../app/server/index.mjs';
import { startCloudRouter } from '../scripts/notebook-cloud-router.mjs';
import { atomicWrite } from '../app/server/storage.mjs';
import { blockedDevice, forwardedAddress, normalizedAddress } from '../app/server/device-access.mjs';
import { deadlineThisMonth, deadlineInDays } from '../app/todos.mjs';
import { notebookRoute } from '../app/client/notebook-route.mjs';

const device = { name: 'cluster-c', addresses: ['192.0.2.11', '2001:db8::20'] };
const policy = { owner: 'owner@test', members: {}, blockedDevices: [device] };

test('the quick-add URL survives direct opening, project queries and hash navigation', () => {
  assert.equal(notebookRoute({pathname:'/todos/new',search:'',hash:''}), '/todos/new');
  assert.equal(notebookRoute({pathname:'/todos/new/',search:'?project=inbox',hash:''}), '/todos/new?project=inbox');
  assert.equal(notebookRoute({pathname:'/todos/new',search:'',hash:'#/todos'}), '/todos');
  assert.equal(notebookRoute({pathname:'/',search:'',hash:'#/todos/new'}), '/todos/new');
});

test('Tomorrow and This month use New York calendar dates, including leap years and year boundaries', () => {
  const now = new Date('2026-11-01T03:59:00Z');
  assert.equal(deadlineInDays(1, now), '2026-11-01');
  assert.equal(deadlineThisMonth(now), '2026-10-31');
  assert.equal(deadlineThisMonth(new Date('2028-02-12T17:00:00Z')), '2028-02-29');
  assert.equal(deadlineThisMonth(new Date('2027-02-12T17:00:00Z')), '2027-02-28');
  assert.equal(deadlineThisMonth(new Date('2026-12-31T17:00:00Z')), '2026-12-31');
});

test('device restrictions normalize both address families and reject malformed forwarding chains', () => {
  assert.equal(normalizedAddress('::ffff:192.0.2.11'), '192.0.2.11');
  assert.equal(forwardedAddress(new Headers({'X-Forwarded-For':'2001:DB8:0:0:0:0:0:20'})), device.addresses[1]);
  for (const address of [...device.addresses, '::ffff:c000:20b', '192.0.2.22, 192.0.2.11', 'unknown', '']) assert.equal(blockedDevice({'x-forwarded-for':address}, policy), true);
  assert.equal(blockedDevice({'x-forwarded-for':'192.0.2.22'}, policy), false);
  assert.equal(blockedDevice({}, policy), false);
  assert.throws(() => blockedDevice({}, {blockedDevices:[{addresses:['invalid']}]}));
});

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-device-test-'));
  atomicWrite(path.join(root,'config/access.json'), JSON.stringify(policy));
  const server = await startNotebook({root,port:0});
  const base = `http://127.0.0.1:${server.port}`; server.origins.add(base);
  t.after(async()=>{await server.close(); fs.rmSync(root,{recursive:true,force:true});});
  return {root,server,base};
}

test('revoked devices cannot use website, API, local login, bearer keys or MCP on either address family', async t => {
  const {server,base} = await fixture(t);
  for (const address of device.addresses) for (const route of ['/','/todos/new','/api/session','/api/projects','/api/notes','/mcp']) {
    const response = await fetch(base+route,{headers:{'Tailscale-User-Login':'owner@test','X-Forwarded-For':address,Authorization:'Bearer '+server.localKey}});
    assert.equal(response.status,403,route); assert.match((await response.json()).error,/device/);
  }
  const allowed = await fetch(base+'/api/session',{headers:{'Tailscale-User-Login':'owner@test','X-Forwarded-For':'192.0.2.22'}});
  assert.equal((await allowed.json()).authenticated,true);
  const local = await fetch(base+'/api/session',{headers:{Authorization:'Bearer '+server.localKey}});
  assert.equal((await local.json()).authenticated,true);
  const login = await fetch(base+'/api/session',{method:'POST',headers:{Origin:base,'Content-Type':'application/json','X-Forwarded-For':device.addresses[0]},body:JSON.stringify({key:server.localKey})});
  assert.equal(login.status,403);
});

test('revoked devices cannot open live editing sockets even with an otherwise valid key', async t => {
  const {server,base} = await fixture(t);
  const socket = new WebSocket(base.replace('http:','ws:')+'/collaboration',{headers:{Origin:base,Authorization:'Bearer '+server.localKey,'X-Forwarded-For':device.addresses[0]}});
  const [error] = await once(socket,'error'); assert.match(error.message,/401|403/);
});

test('the peer cloud route checks the same device policy before injecting any credential', async t => {
  const router = await startCloudRouter({localHost:'linux',localUrl:'http://127.0.0.1:1/mcp',tokenFile:'/unused',peerUrl:'https://secondary.example.ts.net/cloud-peer',owner:'owner@test',syncStatus:'/unused',port:0,accessPolicy:()=>policy});
  t.after(()=>router.close());
  const response = await fetch(`http://127.0.0.1:${router.port}/peer`,{method:'POST',headers:{'Tailscale-User-Login':'owner@test','X-Forwarded-For':device.addresses[0],'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
  assert.equal(response.status,403); assert.match((await response.json()).error,/device/);
});

test('a policy change closes an already open editor socket and denies its next request', async t => {
  const {root,server,base} = await fixture(t), address = '192.0.2.22';
  const socket = new WebSocket(base.replace('http:','ws:')+'/collaboration',{headers:{Origin:base,Authorization:'Bearer '+server.localKey,'X-Forwarded-For':address}});
  await once(socket,'open');
  const closed = once(socket,'close',{signal:AbortSignal.timeout(5000)});
  atomicWrite(path.join(root,'config/access.json'), JSON.stringify({...policy,blockedDevices:[...policy.blockedDevices,{name:'just-revoked-fixture',addresses:[address]}]}));
  const [code] = await closed; assert.equal(code,1008);
  const response = await fetch(base+'/api/session',{headers:{'Tailscale-User-Login':'owner@test','X-Forwarded-For':address}});
  assert.equal(response.status,403);
});
