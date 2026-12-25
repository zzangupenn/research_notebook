export function notebookRoute(location) {
  const path = location.pathname.replace(/\/$/, '');
  return location.hash.slice(1) || (['/todos/new', '/calendar', '/resources', '/file-archive'].includes(path) ? path + location.search : '/');
}
