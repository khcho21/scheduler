/* 한 달의 하늘: 세로축은 6시(지평선)~22시(밤하늘). 하루가 시무~종무 높이의 탑 하나다.
   계산은 하지 않는다. app.js가 넘긴 값만 그린다. */
window.Sky = (() => {
  const FROM = 360, TO = 1320, pct = m => Math.max(0, Math.min(100, (m - FROM) / (TO - FROM) * 100));
  const dur = m => { const h = Math.floor(m / 60), r = Math.round(m % 60); return h && r ? `${h}시간 ${r}분` : h ? `${h}시간` : `${r}분`; };
  const clk = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const WD = '일월화수목금토', short = t => ({ '휴가(4h)': '반차', '봉사(4.5h)': '봉사' }[t] || t);
  let key = '';
  function draw(el, k, days) {
    if (k !== key || !el.firstChild) {   // 달이 바뀔 때만 새로 세운다. 시각을 고치면 있던 탑의 높이만 움직인다
      key = k; el.innerHTML = `<div class="hours">${[9, 12, 15, 18, 21].map(h => `<i style="bottom:${pct(h * 60)}%"><span>${h}시</span></i>`).join('')}</div><div class="towers"></div><div class="tip" hidden></div>`;
      const row = el.querySelector('.towers');
      days.forEach((o, i) => { const b = document.createElement('button'); b.type = 'button'; b.tabIndex = -1; b.className = 'tw' + (o.dow === 1 && i ? ' wk' : '') + (i && o.dow !== 1 ? ' mid' : ''); b.dataset.ds = o.ds; b.style.setProperty('--i', i); b.innerHTML = '<span class="lot"><span class="bar"></span><span class="lab"></span></span><span class="no"></span>'; row.appendChild(b); });
      el.classList.remove('rise'); void el.offsetWidth; el.classList.add('rise');
    }
    days.forEach(o => {
      const b = el.querySelector(`[data-ds="${o.ds}"]`), bar = b.querySelector('.bar'), on = o.in !== null; b._o = o;
      b.classList.toggle('plan', o.plan); b.classList.toggle('today', o.today); b.classList.toggle('off', !on); b.classList.toggle('hol', o.type === '휴일'); b.classList.toggle('late', on && o.out >= 1200);
      if (on) { const lo = pct(o.in), hi = pct(o.out), h = Math.max(1, hi - lo); bar.style.bottom = lo + '%'; bar.style.height = h + '%'; bar.style.backgroundSize = `100% ${10000 / h}%`; bar.style.backgroundPosition = `0 ${h > 99 ? 0 : (100 - hi) / (100 - h) * 100}%`; }
      b.querySelector('.lab').textContent = o.type === '휴일' ? (o.name || '휴일') : short(o.type); b.querySelector('.no').textContent = o.d;
    });
  }
  const text = o => `<b>${+o.ds.slice(5, 7)}월 ${o.d}일 ${WD[o.dow]}</b>${o.in !== null ? `<span>${clk(o.in)} ~ ${clk(o.out)}</span>` : ''}<span>${o.ack === null ? (o.type === '휴일' ? esc(o.name || '휴일') : o.in === null ? '기록 없음' : '기본 시각으로 예정') : `${o.type ? esc(o.type) + ' · ' : ''}인정 ${dur(o.ack)}`}</span>${o.note ? `<span>${esc(o.note)}</span>` : ''}`;
  document.addEventListener('DOMContentLoaded', () => {
    const el = document.getElementById('plot'), body = document.getElementById('calendar-body'), cell = ds => body.querySelector(`[data-date="${ds}"]`);
    let last = null;
    const mark = ds => { if (last) { last.classList.remove('lit'); last = null; } const c = ds && cell(ds); if (c) { c.classList.add('lit'); last = c; } };
    el.addEventListener('mouseover', e => { const b = e.target.closest('.tw'), tip = el.querySelector('.tip'); if (!b || !tip) return; tip.innerHTML = text(b._o); tip.hidden = false;
      const w = tip.offsetWidth, r = b.offsetLeft + b.offsetWidth + 8, top = b._o.out === null ? 40 : pct(b._o.out); tip.style.left = (r + w > el.clientWidth ? b.offsetLeft - w - 8 : r) + 'px'; tip.style.top = `calc((100% - 34px) * ${(100 - top) / 100})`; mark(b.dataset.ds); });
    el.addEventListener('mouseleave', () => { const t = el.querySelector('.tip'); if (t) t.hidden = true; mark(null); });
    el.addEventListener('click', e => { const b = e.target.closest('.tw'), c = b && cell(b.dataset.ds); if (!c) return; c.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); const i = c.querySelector('.ed-out:not(:disabled)') || c.querySelector('.ed-note'); if (i) i.focus({ preventScroll: true }); });
    const near = on => e => { const c = e.target.closest('.day-cell[data-date]'); el.querySelectorAll('.tw.near').forEach(t => t.classList.remove('near')); if (on && c) { const t = el.querySelector(`[data-ds="${c.dataset.date}"]`); if (t) t.classList.add('near'); } };
    body.addEventListener('mouseover', near(true)); body.addEventListener('mouseleave', near(false));
  });
  const m = s => /^\d{2}:\d{2}$/.test(s || '') ? +s.slice(0, 2) * 60 + +s.slice(3) : null;
  /** 칸 맨 위의 하루 띠: 왼쪽 6시, 오른쪽 22시. 하늘 그림과 같은 시각은 같은 색이다 */
  function strip(v, def, noTime) {
    if (noTime || (v.type && !v.ci)) return '<div class="ray"></div>';
    const plan = !v.ci && !v.co, a = m(v.ci) ?? (def && m(def.in)), b = m(v.co) ?? (def && m(def.out)); if (a == null || b == null || b <= a) return '<div class="ray"></div>';
    return `<div class="ray${plan ? ' plan' : ''}"><i style="clip-path:inset(0 ${100 - pct(b)}% 0 ${pct(a)}% round 4px)"></i></div>`;
  }
  function pips(el, total, left) { const n = Math.min(40, Math.ceil(total)), used = total - left; el.innerHTML = Array.from({ length: n }, (_, i) => `<i class="${used >= i + 1 ? 'used' : used > i ? 'half' : ''}"></i>`).join(''); }
  return { draw, dur, strip, pips };
})();
