const employeesEl = document.getElementById('employees');
const alertsEl = document.getElementById('alerts');
const connStatusEl = document.getElementById('connStatus');
const alertFilterEl = document.getElementById('alertFilter');
const refreshAlertsBtn = document.getElementById('refreshAlerts');
const clockEl = document.getElementById('clock');
const tpl = document.getElementById('employeeCardTpl');
const alarmBanner = document.getElementById('alarmBanner');
const alarmTitle = document.getElementById('alarmTitle');
const alarmText = document.getElementById('alarmText');
const alarmToggleBtn = document.getElementById('alarmToggle');
const silenceAlarmBtn = document.getElementById('silenceAlarm');
const adminUserEl = document.getElementById('adminUser');
const logoutBtn = document.getElementById('logoutBtn');

const state = { employees: new Map(), alerts: [], alarmEnabled: true, alarmSilencedUntil: 0, lastAlarmKey: '' };

async function checkAuth(){
  try{
    const r = await fetch('/api/auth/me');
    if(!r.ok){ location.href='/login'; return false; }
    const d = await r.json();
    adminUserEl.textContent = `Admin: ${d.admin.username}`;
    return true;
  }catch(_){ location.href='/login'; return false; }
}

async function guardedFetch(url, opts){
  const r = await fetch(url, opts);
  if(r.status === 401){ location.href='/login'; throw new Error('authentication_required'); }
  return r;
}

function fmtTime(iso){ if(!iso) return '—'; const d=new Date(iso); if(isNaN(d)) return iso; return d.toLocaleString(); }
function ago(iso){ if(!iso) return '—'; const s=Math.max(0, Math.round((Date.now()-new Date(iso).getTime())/1000));
  if(s<60) return `${s}s ago`; const m=Math.floor(s/60); if(m<60) return `${m}m ${s%60}s ago`; const h=Math.floor(m/60); return `${h}h ${m%60}m ago`; }
function humanStatus(s){
  const map={working_present:'Working / Present',temporarily_looking_away:'Temporarily Looking Away',possibly_using_mobile_phone:'Possibly Using Mobile Phone',possibly_sleeping:'Possibly Sleeping',away_from_desk:'Away From Desk',no_person_detected:'No Person Detected',computer_idle:'Computer Idle',camera_unavailable:'Camera Unavailable'};
  return map[s] || (s ? s.replaceAll('_',' ') : 'Unknown');
}
function statusClass(s){
  if(['working_present'].includes(s)) return 's-ok';
  if(['temporarily_looking_away','computer_idle'].includes(s)) return 's-warn';
  if(['possibly_using_mobile_phone','possibly_sleeping','away_from_desk','no_person_detected','camera_unavailable'].includes(s)) return 's-bad';
  return 's-muted';
}
function badgeTone(s){
  if(['working_present'].includes(s)) return 'ok';
  if(['temporarily_looking_away','computer_idle'].includes(s)) return 'warn';
  if(['possibly_using_mobile_phone','possibly_sleeping','away_from_desk','no_person_detected','camera_unavailable'].includes(s)) return 'bad';
  return 'muted';
}
function confPct(c){ return (c===null||c===undefined) ? '—' : `${Math.round(Number(c)*100)}%`; }
function esc(s){ return String(s??'').replace(/[&<>"]/g, m=>({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[m])); }

function isAlarmWorthy(a){
  if(!a || a.status !== 'open') return false;
  if(a.acknowledged_at) return false;
  const t = a.type || '';
  return t === 'possible_sleeping' || t === 'possible_phone_usage' || t === 'extended_absence' || t === 'camera_unavailable';
}

function alarmMessageFor(alert){
  const name = alert.employee_name || alert.employee_id || 'Employee';
  const map = {
    possible_sleeping: `${name}: possible sleeping/eyes-closed detected (AI estimate, ${confPct(alert.confidence)} confidence). Please check the employee immediately.`,
    possible_phone_usage: `${name}: possible mobile phone usage detected (AI estimate, ${confPct(alert.confidence)} confidence). Please verify.`,
    extended_absence: `${name}: away from desk for an extended period. Please verify.`,
    camera_unavailable: `${name}: camera unavailable. Monitoring cannot confirm presence.`
  };
  return map[alert.type] || `${name}: ${alert.type} alert needs review.`;
}

function playAlarmSound(){
  if(!state.alarmEnabled) return;
  if(Date.now() < state.alarmSilencedUntil) return;
  try{
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if(!Ctx) return;
    const ctx = playAlarmSound._ctx || new Ctx();
    playAlarmSound._ctx = ctx;
    if(ctx.state === 'suspended') { ctx.resume().catch(()=>{}); }
    const now = ctx.currentTime;
    const beeps = [0, 0.25, 0.5, 0.9, 1.15];
    beeps.forEach((offset, i)=>{
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'square';
      osc.frequency.value = i % 2 === 0 ? 880 : 660;
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.12, now + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.18);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.2);
    });
  }catch(_){ /* ignore audio errors */ }
}

function updateAlarmBanner(){
  const active = (state.alerts || []).filter(isAlarmWorthy)
    .sort((a,b)=> new Date(b.last_seen_at||b.started_at||0) - new Date(a.last_seen_at||a.started_at||0));
  if(!active.length){
    alarmBanner.classList.add('hidden');
    alarmBanner.classList.remove('alarm-pulse');
    alarmText.textContent = '';
    return;
  }
  const top = active[0];
  const extra = active.length > 1 ? ` (+${active.length - 1} more open alarm alert(s))` : '';
  alarmTitle.textContent = `ALARM: ${humanStatus(top.type).toUpperCase()}`;
  alarmText.textContent = alarmMessageFor(top) + extra + '  (AI-assisted estimate; verify before action.)';
  alarmBanner.classList.remove('hidden');
  alarmBanner.classList.add('alarm-pulse');

  const key = `${top.id}|${top.last_seen_at}|${active.length}`;
  const silenced = Date.now() < state.alarmSilencedUntil;
  if(key !== state.lastAlarmKey && !silenced){
    playAlarmSound();
    state.lastAlarmKey = key;
  }
}

function setAlarmEnabled(enabled){
  state.alarmEnabled = enabled;
  alarmToggleBtn.textContent = `Alarm Sound: ${enabled ? 'ON' : 'OFF'}`;
  alarmToggleBtn.classList.toggle('off', !enabled);
}

function renderEmployees(){
  const items = [...state.employees.values()].sort((a,b)=> (a.employee?.name||'').localeCompare(b.employee?.name||''));
  employeesEl.innerHTML = '';
  if(!items.length){ employeesEl.innerHTML = '<div class="empty">No employees found.</div>'; return; }
  for(const item of items){
    const e=item.employee||{}; const ev=item.lastEvent; const agent=item.agent; const alerts=(item.openAlerts||[]);
    const node = tpl.content.firstElementChild.cloneNode(true);
    node.querySelector('.name').textContent = e.name || e.id;
    node.querySelector('.meta').textContent = `${e.role || '—'} • ${e.department || '—'} • ${e.email || 'no email'}`;
    const badge = node.querySelector('.status-badge');
    const st = ev?.status || (agent ? 'no_recent_event' : 'offline');
    badge.textContent = humanStatus(st) + (ev?.details?.test_mode ? ' (TEST)' : '');
    badge.className = `status-badge ${statusClass(st)}`;

    const consent = node.querySelector('.consent');
    consent.textContent = e.consent_given ? 'Consent: recorded (monitoring permitted by policy)' : 'Consent: NOT recorded (agent should not monitor)';
    consent.className = `consent ${e.consent_given ? 'ok':'no'}`;

    node.querySelector('.v-status').textContent = humanStatus(ev?.status);
    node.querySelector('.v-conf').textContent = confPct(ev?.confidence);
    const ca = ev?.computer_activity;
    node.querySelector('.v-computer').textContent = ev ? (
      [ca?.active_app || ca?.active_window || '—', ca?.is_idle ? '(idle)' : '(active)'].filter(Boolean).join(' ')
    ) : (agent ? 'no events yet' : 'agent offline');
    const seen = ev?.observed_at || agent?.last_seen_at;
    node.querySelector('.v-seen').textContent = seen ? `${fmtTime(seen)} (${ago(seen)})` : '—';
    const idle = ev?.details?.idle_seconds ?? ev?.details?.computer_idle_seconds;
    node.querySelector('.v-idle').textContent = (idle!==undefined && idle!==null) ? `${idle}s` : '—';
    node.querySelector('.v-camera').textContent = ev ? (ev.camera_available ? 'Available' : 'Unavailable') : '—';
    const mon = ev ? (ev.monitoring_active ? (agent?.paused ? 'Paused by employee' : 'Active') : 'Inactive') : (agent?.monitoring_active ? 'Agent active' : '—');
    node.querySelector('.v-monitoring').textContent = mon;
    node.querySelector('.v-alerts').textContent = alerts.length ? `${alerts.length} open` : 'None';

    const detailObj = ev ? {
      status: ev.status,
      confidence: ev.confidence,
      observed_at: ev.observed_at,
      reason: ev.details?.reason,
      face_detected: ev.details?.face_detected,
      looking_away_ratio: ev.details?.looking_away_ratio,
      eyes_closed_ratio: ev.details?.eyes_closed_ratio,
      phone_detected_ratio: ev.details?.phone_detected_ratio,
      consecutive_observations: ev.details?.consecutive_observations,
      active_window: ev.details?.active_window,
      idle_seconds: ev.details?.idle_seconds,
      source: ev.details?.source,
      test_mode: ev.details?.test_mode
    } : { note: 'No AI observation received yet.' };
    node.querySelector('.v-details').textContent = JSON.stringify(detailObj, null, 2);

    const snapImg = node.querySelector('.snapshot-img');
    const snapMeta = node.querySelector('.snapshot-meta');
    if(item.snapshot && item.snapshot.has_image){
      snapImg.src = `data:image/jpeg;base64,${item.snapshot.image_jpg_base64}`;
      snapImg.style.display = 'block';
      snapMeta.textContent = `Captured: ${fmtTime(item.snapshot.captured_at)} (${ago(item.snapshot.captured_at)}) • consent-gated • not continuous video`;
    } else {
      snapImg.removeAttribute('src');
      snapImg.style.display = 'none';
      snapMeta.textContent = 'No consent-gated snapshot received from this agent yet.';
    }

    // border hint by tone
    node.style.borderColor = ({ok:'#2d5a36', warn:'#6a5320', bad:'#7a2e2a', muted:'#3a4a5d'})[badgeTone(st)] || '#3a4a5d';
    employeesEl.appendChild(node);
  }
}

async function loadAlerts(){
  const status = alertFilterEl.value;
  const res = await guardedFetch(`/api/alerts?status=${encodeURIComponent(status)}`);
  state.alerts = await res.json();
  renderAlerts();
  updateAlarmBanner();
}

function renderAlerts(){
  const items = state.alerts || [];
  alertsEl.innerHTML = '';
  if(!items.length){ alertsEl.innerHTML = `<div class="empty">No ${esc(alertFilterEl.value)} alerts.</div>`; return; }
  for(const a of items){
    const div = document.createElement('div');
    div.className = `alert sev-${esc(a.severity||'info')}`;
    div.innerHTML = `
      <div class="alert-top">
        <div>
          <div class="alert-title">${esc(a.employee_name || a.employee_id)} — ${esc(a.type.replaceAll('_',' '))}</div>
          <div class="alert-meta">Severity: ${esc(a.severity)} • Confidence: ${esc(confPct(a.confidence))} • Started: ${esc(fmtTime(a.started_at))} • Last seen: ${esc(fmtTime(a.last_seen_at))}</div>
        </div>
        <div class="pill ${a.status==='open'?'pill-bad':'pill-muted'}">${esc(a.status)}</div>
      </div>
      <div class="alert-msg">${esc(a.message)}</div>
      <div class="alert-meta">AI-assisted estimate. Verify with context before taking action.${a.acknowledged_at ? ` Acknowledged by ${esc(a.acknowledged_by||'manager')} at ${esc(fmtTime(a.acknowledged_at))}.` : ''}</div>
      <div class="alert-actions">
        ${a.status==='open' && !a.acknowledged_at ? `<button class="btn" data-ack="${esc(a.id)}">Acknowledge</button>` : ''}
        <span class="alert-meta">Alert ID: ${esc(a.id.slice(0,8))}</span>
      </div>`;
    alertsEl.appendChild(div);
  }
  alertsEl.querySelectorAll('[data-ack]').forEach(btn=> btn.addEventListener('click', async ()=>{
    btn.disabled = true;
    await guardedFetch(`/api/alerts/${encodeURIComponent(btn.dataset.ack)}/ack`, {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({acknowledged_by:'dashboard-manager'})});
    await loadAlerts();
    await refreshEmployees();
  }));
}

async function refreshEmployees(){
  const res = await guardedFetch('/api/employees');
  const data = await res.json();
  state.employees.clear();
  for(const item of data) state.employees.set(item.employee.id, item);
  renderEmployees();
}

function connectWs(){
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = ()=>{ connStatusEl.textContent='Live'; connStatusEl.className='pill pill-ok'; };
  ws.onclose = ()=>{ connStatusEl.textContent='Disconnected - retrying'; connStatusEl.className='pill pill-bad'; setTimeout(connectWs, 1500); };
  ws.onerror = ()=>{ connStatusEl.textContent='Connection error'; connStatusEl.className='pill pill-bad'; };
  ws.onmessage = (ev)=>{
    let msg; try{ msg=JSON.parse(ev.data); } catch { return; }
    if(msg.type==='snapshot'){
      state.employees.clear();
      for(const item of (msg.payload.employees||[])) state.employees.set(item.employee.id, item);
      renderEmployees();
      loadAlerts();
    } else if(msg.type==='status_update' || msg.type==='alerts_update'){
      const p = msg.payload;
      if(p && p.employee && p.employee.id){ state.employees.set(p.employee.id, { ...(state.employees.get(p.employee.id)||{}), ...p }); renderEmployees(); }
      if(msg.type==='alerts_update') loadAlerts();
    } else if(msg.type==='agent_registered' || msg.type==='consent_update' || msg.type==='alert_ack'){
      refreshEmployees().catch(()=>{}); loadAlerts().catch(()=>{});
    }
  };
}

logoutBtn.addEventListener('click', async ()=>{ await fetch('/api/auth/logout',{method:'POST'}); location.href='/login'; });
refreshAlertsBtn.addEventListener('click', loadAlerts);
alertFilterEl.addEventListener('change', loadAlerts);
alarmToggleBtn.addEventListener('click', ()=> setAlarmEnabled(!state.alarmEnabled));
silenceAlarmBtn.addEventListener('click', ()=>{ state.alarmSilencedUntil = Date.now() + 60000; alarmBanner.classList.remove('alarm-pulse'); });
setInterval(()=>{ clockEl.textContent = new Date().toLocaleString(); }, 1000);
clockEl.textContent = new Date().toLocaleString();
setAlarmEnabled(true);
checkAuth().then(ok=>{
  if(!ok) return;
  refreshEmployees();
  loadAlerts();
  connectWs();
});
setInterval(()=>{ // refresh relative times/idle display
  renderEmployees();
  updateAlarmBanner();
}, 15000);
