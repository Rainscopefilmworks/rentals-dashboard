// New-booking alert for the TV: colour sweep (style B) + marimba run sound (Bailey, Dec 17).
// The server sends an SSE "booking" event; this shows the card for a few seconds and plays the sound.
// Staging bookings are orange and play the darker, shorter staging version.
(function () {
  const nt=m=>440*2**((m-69)/12);
  function ir(a,dur,dec){const n=Math.floor(a.sampleRate*dur),b=a.createBuffer(2,n,a.sampleRate);for(let c=0;c<2;c++){const d=b.getChannelData(c);let lp=0;for(let i=0;i<n;i++){const t=i/n;lp+=((Math.random()*2-1)-lp)*(0.55-0.4*t);d[i]=lp*Math.pow(1-t,dec)*(i<a.sampleRate*.012?i/(a.sampleRate*.012):1)}}return b}
  function build(a){
    const comp=a.createDynamicsCompressor();comp.threshold.value=-16;comp.knee.value=8;comp.ratio.value=3.5;comp.attack.value=.004;comp.release.value=.3;
    const out=a.createGain();out.gain.value=.85;comp.connect(out).connect(a.destination);
    const M=a.createGain();M.connect(comp);
    const conv=a.createConvolver();conv.buffer=ir(a,3.4,2.6);const R=a.createGain();const rw=a.createGain();rw.gain.value=.55;R.connect(conv);conv.connect(rw).connect(comp);
    const D=a.createGain(),dl=a.createDelay(1),dr=a.createDelay(1),fb=a.createGain(),dlp=a.createBiquadFilter(),mg=a.createChannelMerger(2),dg=a.createGain();
    dl.delayTime.value=.19;dr.delayTime.value=.285;fb.gain.value=.32;dlp.type='lowpass';dlp.frequency.value=3200;dg.gain.value=.32;
    D.connect(dl);dl.connect(dlp).connect(dr);dr.connect(fb).connect(dl);dl.connect(mg,0,0);dr.connect(mg,0,1);mg.connect(dg);dg.connect(comp);dg.connect(R);
    const nb=a.createBuffer(1,a.sampleRate*2,a.sampleRate),nd=nb.getChannelData(0);for(let i=0;i<nd.length;i++)nd[i]=Math.random()*2-1;
    return {a,M,R,D,nb};
  }
  /* a voice bus: panned, with dry/reverb/delay sends */
  function bus(S,pan=0,dry=1,wet=.5,dly=0){const a=S.a,g=a.createGain(),p=a.createStereoPanner();p.pan.value=pan;g.connect(p);const sd=a.createGain();sd.gain.value=dry;p.connect(sd).connect(S.M);const sw=a.createGain();sw.gain.value=wet;p.connect(sw).connect(S.R);if(dly){const sl=a.createGain();sl.gain.value=dly;p.connect(sl).connect(S.D)}return g}
  function env(g,t,vol,att,dec){g.gain.setValueAtTime(0,t);g.gain.linearRampToValueAtTime(vol,t+att);g.gain.exponentialRampToValueAtTime(.0001,t+att+dec)}
  function osc(a,type,f,t,end){const o=a.createOscillator();o.type=type;o.frequency.setValueAtTime(f,t);o.start(t);o.stop(end);return o}
  /* FM bell: sine carrier + decaying modulator, plus a soft octave partial */
  function bell(S,t,f,{vol=.25,dur=2.2,ratio=3.5,idx=2.2,pan=0,wet=.6,dly=.25}={}){
    const a=S.a,b=bus(S,pan,1,wet,dly),g=a.createGain();env(g,t,vol,.003,dur);g.connect(b);
    const c=osc(a,'sine',f,t,t+dur+.1),m=osc(a,'sine',f*ratio,t,t+dur+.1),mg=a.createGain();
    mg.gain.setValueAtTime(f*idx,t);mg.gain.exponentialRampToValueAtTime(f*.02,t+dur*.6);m.connect(mg).connect(c.frequency);c.connect(g);
    const h=osc(a,'sine',f*2.001,t,t+dur),hg=a.createGain();env(hg,t,vol*.18,.002,dur*.4);h.connect(hg).connect(b);
  }
  /* marimba: wooden bar with fast-decaying overtones and a mallet click */
  function mallet(S,t,f,{vol=.3,pan=0,wet=.35,dly=.3,dec=.9}={}){
    const a=S.a,b=bus(S,pan,1,wet,dly);
    [[1,vol,dec],[3.98,vol*.35,.12],[9.9,vol*.12,.03]].forEach(([r,v,d])=>{const o=osc(a,'sine',f*r,t,t+d+.1),g=a.createGain();env(g,t,v,.002,d);o.connect(g).connect(b)});
    noiseHit(S,t,{vol:vol*.25,dur:.02,type:'bandpass',f0:f*6,f1:f*6,q:2,pan,wet:.1});
  }
  /* warm pad: detuned saws + sub triangle through an opening lowpass */
  function pad(S,t,freqs,{vol=.12,att=.4,hold=.6,rel=2,c0=500,c1=2400,q=.8,pan=0,wet=.8}={}){
    const a=S.a,b=bus(S,pan,1,wet,.15),lp=a.createBiquadFilter(),g=a.createGain();lp.type='lowpass';lp.Q.value=q;
    lp.frequency.setValueAtTime(c0,t);lp.frequency.exponentialRampToValueAtTime(c1,t+att+hold*.5);lp.frequency.exponentialRampToValueAtTime(c0*.8,t+att+hold+rel);
    g.gain.setValueAtTime(0,t);g.gain.linearRampToValueAtTime(vol,t+att);g.gain.setValueAtTime(vol,t+att+hold);g.gain.exponentialRampToValueAtTime(.0001,t+att+hold+rel);
    lp.connect(g).connect(b);const end=t+att+hold+rel+.1;
    freqs.forEach((f,i)=>{[-7,7].forEach(ct=>{const o=osc(a,'sawtooth',f,t,end);o.detune.value=ct+(i%2?3:-3);const og=a.createGain();og.gain.value=1/freqs.length;o.connect(og).connect(lp)})});
    const s=osc(a,'triangle',freqs[0]/2,t,end),sg=a.createGain();sg.gain.value=.5;s.connect(sg).connect(lp);
  }
  /* sub boom: pitch-dropping sine with a little drive */
  function boom(S,t,{f0=110,f1=36,dur=1.6,vol=.7}={}){
    const a=S.a,b=bus(S,0,1,.15),o=osc(a,'sine',f0,t,t+dur+.1),g=a.createGain(),ws=a.createWaveShaper();
    const k=new Float32Array(256);for(let i=0;i<256;i++){const x=i/128-1;k[i]=Math.tanh(2.2*x)}ws.curve=k;
    o.frequency.exponentialRampToValueAtTime(f1,t+dur*.5);env(g,t,vol,.004,dur);o.connect(ws).connect(g).connect(b);
  }
  /* filtered noise: clicks, claps, whooshes and reverse swells */
  function noiseHit(S,t,{vol=.3,dur=.2,att=.001,type='bandpass',f0=1500,f1=1500,q=1,pan=0,wet=.4,dly=0,rev=false}={}){
    const a=S.a,b=bus(S,pan,1,wet,dly),s=a.createBufferSource(),f=a.createBiquadFilter(),g=a.createGain();
    s.buffer=S.nb;s.loop=true;f.type=type;f.Q.value=q;f.frequency.setValueAtTime(f0,t);f.frequency.exponentialRampToValueAtTime(f1,t+dur);
    if(rev){g.gain.setValueAtTime(.0001,t);g.gain.exponentialRampToValueAtTime(vol,t+dur);g.gain.linearRampToValueAtTime(0,t+dur+.03)}else env(g,t,vol,att,dur);
    s.connect(f).connect(g).connect(b);s.start(t,Math.random());s.stop(t+dur+att+.1);
  }
  
  // Marimba run: a quick run up the scale with stereo echoes, landing on a chord over a little bass.
  const SOUND = {
    live: (S, t) => {
      [60, 62, 64, 67, 69, 72, 76].forEach((m, i) => mallet(S, t + i * 0.065, nt(m), { vol: 0.28, pan: -0.7 + i * 0.23 }));
      [72, 76, 79].forEach((m) => mallet(S, t + 0.5, nt(m), { vol: 0.22, dly: 0.45 }));
      boom(S, t + 0.5, { f0: 80, f1: 45, dur: 0.5, vol: 0.35 });
      pad(S, t + 0.45, [48, 55, 60, 64].map(nt), { vol: 0.06, att: 0.1, hold: 0.3, rel: 1.5, c0: 600, c1: 2000 });
    },
    staging: (S, t) => {
      [69, 67, 64, 60].forEach((m, i) => mallet(S, t + i * 0.09, nt(m), { vol: 0.26, pan: 0.5 - i * 0.3 }));
      [57, 60, 64].forEach((m) => mallet(S, t + 0.4, nt(m), { vol: 0.2 }));
    },
  };

  let S = null;
  function playSound(kind) {
    try {
      if (!S) S = build(new (window.AudioContext || window.webkitAudioContext)());
      if (S.a.state === 'suspended') S.a.resume();
      SOUND[kind === 'staging' ? 'staging' : 'live'](S, S.a.currentTime + 0.05);
    } catch (e) {
      console.warn('booking alert sound failed', e);
    }
  }

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : '—');

  const el = document.createElement('div');
  el.className = 'booking-alert';
  el.setAttribute('aria-live', 'assertive');
  document.body.appendChild(el);

  const queue = [];
  let showing = false;
  let reloadWanted = false;
  window.bookingAlertBusy = () => showing || queue.length > 0;
  window.requestReload = () => { if (window.bookingAlertBusy()) reloadWanted = true; else location.reload(); };

  const SHOW_MS = 9000;

  function show(b) {
    showing = true;
    const staging = !!b.staging;
    const gear = (b.gear || []).slice(0, 6);
    const more = (b.gear || []).length - gear.length;
    el.innerHTML =
      '<div class="ba-bg"></div>' +
      '<div class="ba-card">' +
      '<div class="ba-badge">STAGING · TEST BOOKING</div>' +
      '<div class="ba-icon"><svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.2 4.2L19 7"/></svg></div>' +
      '<div class="ba-kicker">NEW BOOKING · ' + esc(b.number) + '</div>' +
      '<div class="ba-who">' + esc(b.client) + '</div>' +
      '<div class="ba-dates">Pickup ' + esc(day(b.pickupAt)) + ' · Return ' + esc(day(b.returnAt)) + '</div>' +
      '<ul class="ba-items">' + gear.map((g) => '<li>' + esc(g.name) + '<b>×' + esc(g.qty) + '</b></li>').join('') +
      (more > 0 ? '<li>and ' + more + ' more</li>' : '') + '</ul>' +
      '<div class="ba-total"><span>Total</span><span>' + esc(b.total) + '</span></div>' +
      '</div>';
    el.className = 'booking-alert' + (staging ? ' stg' : '');
    void el.offsetWidth;
    el.classList.add('show');
    playSound(staging ? 'staging' : 'live');
    setTimeout(() => el.classList.add('out'), SHOW_MS);
    setTimeout(() => {
      el.className = 'booking-alert';
      showing = false;
      if (queue.length) setTimeout(() => show(queue.shift()), 400);
      else if (reloadWanted) location.reload();
    }, SHOW_MS + 900);
  }

  window.showBookingAlert = (b) => { if (showing) queue.push(b); else show(b); };
})();
