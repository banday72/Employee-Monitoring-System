# EMS (AI-Powered Real-Time Employee Monitoring System)

Consent-based employee monitoring prototype for an office environment. It uses a local desktop agent (webcam + computer activity signals) that sends **status events** to a central server; the admin dashboard shows live status and AI-assisted alerts.

## What this implements
- **Live webcam monitoring (local agent):** OpenCV captures webcam frames on the employee computer with explicit consent/config. The agent shows a local preview window with a visible "Monitoring ACTIVE/PAUSED" indicator.
- **AI-based visual status estimation (real, heuristic + MediaPipe when available):** face presence, head/gaze-away heuristic, eyes-closed heuristic, and a conservative phone-usage heuristic. Statuses are smoothed over multiple observations (not single-frame proof) and include confidence.
- **Computer activity signals:** local keyboard/mouse activity idle timer (no key content captured) via `pynput`.
- **Real-time admin dashboard:** Node/Express + WebSocket dashboard shows employee cards, current status, confidence, idle/camera/monitoring state, and open alerts.
- **AI alerts (review-required):** extended absence, prolonged inactivity, possible phone usage (repeated), possible sleeping (repeated), camera unavailable. Alerts include timestamps/confidence and can be acknowledged.
- **Privacy/consent controls:** no secret camera activation, no continuous video recording/storage by default, monitoring requires employee-record consent + agent-confirmed consent, local pause/quit controls.

## Architecture (proposed/implemented)
- **Desktop Agent (Python, `agent/`)**
  - Captures webcam frames locally with OpenCV.
  - Uses MediaPipe Face Mesh (if installed) for face/eye/head-orientation heuristics; falls back to OpenCV Haar face detection.
  - Tracks local input activity (idle seconds) using `pynput` listeners (counts activity only).
  - Smooths observations in a rolling window before emitting a status event.
  - Sends JSON status events to backend (`POST /api/events`) every few seconds / on change.
  - Shows local preview window; keys: `p` pause/resume, `q` quit.

- **Backend (Node.js, `server/`)**
  - Express REST API + SQLite (`better-sqlite3`) for employees, agents, status events, alerts.
  - WebSocket (`ws`) pushes `snapshot`/`status_update`/`alerts_update` to dashboards in real time.
  - Alert engine evaluates event history over time windows and creates/resolves open alerts with timestamps/confidence.

- **Admin Dashboard (`dashboard/`)**
  - Static HTML/CSS/JS served by backend.
  - Receives live updates via WebSocket and renders employee status cards + alert review queue.
  - Displays "AI estimate" / confidence and does **not** show remote raw webcam video by default (privacy-preserving).

## Data flow
1. Agent registers (`/api/agents/register`) with consent confirmation.
2. Agent analyzes webcam locally + reads idle timer.
3. Agent posts status event (`/api/events`) with confidence + explainable metrics.
4. Server stores event, evaluates alert rules, broadcasts updates via WebSocket.
5. Dashboard updates in real time; manager can acknowledge alerts.

## Database (SQLite)
- `employees`: identity + consent flag.
- `agents`: agent/computer, last seen, monitoring/camera state, policy JSON.
- `status_events`: time-series AI status observations (no video frames).
- `alerts`: open/resolved AI-assisted alerts with timestamps, confidence, ack.

## Status labels (AI estimates)
- Working / Present
- Temporarily Looking Away
- Possibly Using Mobile Phone
- Possibly Sleeping
- Away From Desk
- No Person Detected
- Computer Idle
- Camera Unavailable

## Important privacy/safety rules
- Monitoring is **transparent and consent-based**. Do not use secretly.
- No continuous video recording or storage by default (`snapshot_storage` defaults false; not implemented).
- Dashboard receives status/metrics events, not raw webcam video.
- AI outputs are **probabilistic estimates**; repeated observations + confidence are required before alerting.
- Managers should review alerts before taking action.

## Run (Windows)
### 1) Start backend/dashboard
```bat
cd "C:\Users\ahmedbanday\Downloads\Employee Monitoring System"
npm install
npm run start
```
Open: `http://localhost:3000` → login with **admin** / **admin123** (change before production). The SQLite DB is seeded with 100 employees on first run.

There is **no employee web test portal**. Employees authenticate inside the desktop agent; only the real agent sends status events.

### 2) Start desktop agent (on employee machine)
```bat
cd "C:\Users\ahmedbanday\Downloads\Employee Monitoring System\agent"
copy config.example.json config.json
REM edit config.json: set username, consent_confirmed=true, server_url
run_agent.bat
```
The agent prompts for employee username/password on start. Default test logins: `emp-1` … `emp-100` with password `emp123` (change before production). After login, the agent runs local webcam/AI analysis continuously and posts real status events using a bearer token.

Agent preview keys: `p` pause/resume, `q` quit.

Automatic alert timing (from `config.json` policy): phone usage and sleeping require **180 seconds (3 minutes)** of repeated observations before an alert is raised; away/idle require 300 seconds. No manual trigger is needed.

## Config notes (`agent/config.json`)
- `consent_confirmed`: must be `true` and employee must have consent recorded on server.
- `show_preview`: local webcam preview window (transparent monitoring).
- `sample_interval_seconds` / `smoothing_window_seconds`: controls observation frequency/smoothing.
- `alert_thresholds`: away/idle/phone/sleeping thresholds (seconds) used by server policy.

## Testing / verification
- `npm run start` launches server and serves dashboard.
- `node --check server/index.js` syntax check.
- Python compile check: `py -3 -m py_compile agent/agent.py agent/vision.py agent/monitoring.py`
- Manual end-to-end: run server, run agent, confirm dashboard status changes and alerts trigger after thresholds.

## Known limitations (prototype)
- Phone-usage detection is a conservative heuristic (not an object detector) to avoid heavy models; requires repeated observations and is labeled "possible".
- No remote live video stream to dashboard by default (privacy choice). Local preview exists on agent machine.
- Basic admin authentication/role is included with default credentials; rotate `admin123` and set a strong `SESSION_SECRET` before production.
- Windows-focused agent run script; Python deps (MediaPipe/OpenCV) require local install.
