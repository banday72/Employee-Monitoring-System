const nameEl = document.getElementById('employeeName');
const metaEl = document.getElementById('employeeMeta');
const authStatusEl = document.getElementById('authStatus');
const resultEl = document.getElementById('result');
const logoutBtn = document.getElementById('logoutBtn');
const confidenceEl = document.getElementById('confidence');
const durationEl = document.getElementById('duration');
const observationsEl = document.getElementById('observations');

async function checkAuth(){
  try{
    const r = await fetch('/api/employee/me');
    if(r.status === 401){ location.href='/employee/login'; return false; }
    const data = await r.json();
    const e = data.employee;
    nameEl.textContent = e.name || e.id;
    metaEl.textContent = `${e.role || '—'} • ${e.department || '—'} • ${e.id}`;
    authStatusEl.textContent = 'Session active';
    authStatusEl.className = 'pill pill-ok';
    return true;
  }catch(_){
    authStatusEl.textContent = 'Session error';
    authStatusEl.className = 'pill pill-bad';
    return false;
  }
}

function human(s){ return (s || '').replaceAll('_', ' ').toUpperCase(); }

async function sendTest(button){
  const status = button.dataset.status;
  const confidence = Number(confidenceEl.value || 0.8);
  const duration = Number(button.dataset.duration || durationEl.value || 45);
  const observations = Number(button.dataset.observations || observationsEl.value || 6);
  resultEl.textContent = `Sending ${observations} simulated ${human(status)} event(s) over ${duration}s…`;
  button.disabled = true;
  try{
    const r = await fetch('/api/employee/test-event', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ status, confidence, duration_seconds:duration, observations })
    });
    const data = await r.json();
    if(!r.ok) throw new Error(JSON.stringify(data.error || data));
    resultEl.textContent = [
      `Done: ${data.events_created} simulated event(s) sent.`,
      `Alerts opened: ${(data.alerts_opened || []).join(', ') || 'none'}`,
      `Alerts resolved: ${(data.alerts_resolved || []).join(', ') || 'none'}`,
      'Check the admin dashboard for the live update and alarm.'
    ].join('\n');
  }catch(ex){
    resultEl.textContent = 'Failed: ' + ex.message;
  }finally{
    button.disabled = false;
  }
}

document.querySelectorAll('[data-status]').forEach(btn => btn.addEventListener('click', ()=> sendTest(btn)));
logoutBtn.addEventListener('click', async ()=>{
  await fetch('/api/employee/logout', {method:'POST'});
  location.href='/employee/login';
});
checkAuth();
