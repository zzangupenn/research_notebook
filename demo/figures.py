"""Rebuild the synthetic transit illustration and silent clip (NumPy, Matplotlib, FFmpeg)."""
from pathlib import Path
import subprocess
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

out = Path(__file__).parent / 'media'
rng = np.random.default_rng(34)
bg = '#101725'
cyan = '#72e2db'
ink = '#d8e5f9'
grid = '#293349'
plt.rcParams.update({'font.family': 'DejaVu Sans', 'font.size': 13, 'text.color':ink,
                     'axes.facecolor':bg, 'figure.facecolor':bg, 'xtick.color':'#aab9d2',
                     'ytick.color':'#aab9d2','axes.edgecolor':grid,'axes.labelcolor':ink})

def flux(t):
    # Fractional overlap of a 0.1-radius planet with a uniformly bright stellar disc.
    r = .1
    d = np.hypot(.68 * t, .32)
    q = np.clip(d, 1-r, 1+r)
    a = np.arccos(np.clip((q*q+1-r*r)/(2*q),-1,1))
    b = np.arccos(np.clip((q*q+r*r-1)/(2*q*r),-1,1))
    return 1 - (a + r*r*b - q*np.sin(a))/np.pi

time = np.linspace(-4,4,440)
sample = flux(time)+rng.normal(0,.00085,len(time))
fig, ax = plt.subplots(figsize=(12,4.25),dpi=140)
fig.subplots_adjust(left=.095, right=.973, top=.79, bottom=.20)
fig.text(.04,.885,'Transit profile',fontsize=19,weight='bold')
fig.text(.965,.894,'SYNTHETIC PHOTOMETRY     /     TARGET  04',ha='right',color='#99b1d6',fontsize=11)
ax.set(xlim=(-4,4),ylim=(.986,1.004),xlabel='Time from mid-transit (hours)', ylabel='Relative flux')
ax.grid(color=grid,lw=.8);ax.set_axisbelow(True)
ax.axvspan(-1.55,1.55,color='#6c81dd',alpha=.095)
ax.scatter(time,sample,s=13,color='#a49af8',alpha=.78,lw=0,label='Observed samples')
ax.plot(time,flux(time),lw=2.6,color=cyan,label='Transit model')
ax.annotate('1.00% depth', xy=(0,.9901), xytext=(0,.995), ha='center',color=cyan,
            arrowprops={'arrowstyle':'->','color':cyan})
ax.set_yticks([.988,.992,.996,1])
ax.legend(frameon=False,loc='lower right', fontsize=11,markerscale=1.5)
fig.savefig(out/'transit.png')
plt.close(fig)

# Synchronized orbit view and flux trace. Use physical coordinates for the occultation.
fig=plt.figure(figsize=(8,4.5),dpi=100)
sky=fig.add_axes([.02,.33,.96,.62],facecolor=bg)
sky.axis('off')
y,x=np.mgrid[-1.18:1.18:280j,-3.2:3.2:760j]
d=np.hypot(x,y)
halo=np.exp(-np.maximum(d-1,0)*8)
rgb=np.array([16,23,37])+halo[...,None]*[107,56,11]
rgb[d<=1]=np.array([255,226,163])-(d[d<=1]**6)[:,None]*[4,57,76]
sky.imshow(rgb.astype('uint8'),extent=(-3.2,3.2,-1.18,1.18),origin='lower')
planet=plt.Circle((0,.32),.1,color='#070b15');sky.add_patch(planet)
sky.text(-3, .94,'TARGET 04',color=cyan,fontsize=11)
sky.text(-3, .74,'Simulated transit',fontsize=12)
ax=fig.add_axes([.09,.10,.84,.20])
ax.set(xlim=(-4,4),ylim=(.987,1.003),yticks=[.99,1.0],xticks=[-4,-2,0,2,4])
ax.grid(color=grid)
ax.tick_params(labelsize=10)
ax.plot(time,flux(time),lw=1.6,color='#485575')
trace,=ax.plot([],[],lw=2.6,color=cyan)
dot,=ax.plot([],[],'o',color='#ffdf99',ms=6)
with subprocess.Popen(['ffmpeg','-loglevel','error','-y','-f','rawvideo','-pixel_format','rgba','-video_size','800x450','-framerate','24','-i','-','-an','-c:v','libx264','-pix_fmt','yuv420p','-movflags','+faststart',str(out/'transit.mp4')],stdin=subprocess.PIPE) as proc:
    for t in np.linspace(-4,4,144):
        planet.center=(.68*t,.32)
        trace.set_data(time[time<=t],flux(time[time<=t]))
        dot.set_data([t],[flux(t)])
        fig.canvas.draw()
        proc.stdin.write(fig.canvas.buffer_rgba())
    proc.stdin.close()
    if proc.wait(): raise RuntimeError('Video encoding failed')
