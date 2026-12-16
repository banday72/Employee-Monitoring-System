import argparse
import json
import os
import platform
import signal
import sys
import time
import uuid
import base64
import getpass
from datetime import datetime, timezone

import requests
try:
    import cv2
except Exception:
    cv2 = None

from monitoring import ActivityMonitor, ObservationWindow
from vision import VisionAnalyzer


def now_iso():
    return datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')


def load_config(path):
    with open(path, 'r', encoding='utf-8-sig') as f:
        return json.load(f)


def clamp01(v):
    return max(0.0, min(1.0, float(v)))


class AgentApp:
    def __init__(self, config):
        self.cfg = config
        self.server = config.get('server_url', 'http://localhost:3000').rstrip('/')
        self.http = requests.Session()
        self.token = None
        self.employee_name = None
        self.employee_id = config.get('employee_id')
        self.agent_id = config.get('agent_id') or f"agent-{self.employee_id or 'user'}-{uuid.uuid4().hex[:8]}"
        self.computer_name = config.get('computer_name') or platform.node()
        self.interval = float(config.get('sample_interval_seconds', 3))
        self.window_seconds = int(config.get('smoothing_window_seconds', 20))
        self.show_preview = bool(config.get('show_preview', True))
        self.camera_index = int(config.get('camera_index', 0))
        self.idle_threshold = int(config.get('idle_threshold_seconds', 120))
        self.policy = config.get('policy', {})
        self.policy.setdefault('monitoring_enabled', True)
        self.policy.setdefault('camera_enabled', True)
        # Consent-gated low-res dashboard snapshot (not continuous video).
        self.policy.setdefault('snapshot_storage', bool(config.get('share_snapshot', True)))
        self.policy.setdefault('alert_thresholds', {})

        self.activity = ActivityMonitor(idle_threshold_seconds=self.idle_threshold)
        self.window = ObservationWindow(maxlen=120)
        self.vision = None
        self.running = True
        self.paused = False
        self.monitoring_active = True
        self.consent_ok = False
        self.camera_available = False
        self.last_sent_status = None
        self.last_sent_at = 0.0
        self.snapshot_interval = max(2.0, float(config.get('snapshot_interval_seconds', 10)))
        self.last_snapshot_at = 0.0

    def encode_snapshot(self, frame):
        if cv2 is None or frame is None:
            return None
        try:
            h, w = frame.shape[:2]
            scale = min(1.0, 400.0 / max(1, w))
            small = cv2.resize(frame, (max(1, int(w*scale)), max(1, int(h*scale))), interpolation=cv2.INTER_AREA)
            ok, buf = cv2.imencode('.jpg', small, [cv2.IMWRITE_JPEG_QUALITY, 55])
            if not ok:
                return None
            return base64.b64encode(buf.tobytes()).decode('ascii')
        except Exception:
            return None

    def stop(self, *_):
        self.running = False

    def api_post(self, path, payload, timeout=8):
        headers = {}
        if self.token:
            headers['Authorization'] = f'Bearer {self.token}'
        r = self.http.post(f'{self.server}{path}', json=payload, headers=headers, timeout=timeout)
        if not r.ok:
            raise RuntimeError(f'HTTP {r.status_code}: {r.text[:500]}')
        return r.json()

    def login(self):
        default_username = self.cfg.get('username') or self.employee_id or ''
        username = os.environ.get('EMS_EMPLOYEE_USERNAME') or input(f'Employee username [{default_username}]: ').strip() or default_username
        password = os.environ.get('EMS_EMPLOYEE_PASSWORD') or getpass.getpass('Employee password: ')
        data = self.api_post('/api/agent/login', {'username':username, 'password':password}, timeout=8)
        self.token = data['token']
        self.employee_id = data['employee']['id']
        self.employee_name = data['employee']['name']
        if not self.cfg.get('agent_id'):
            self.agent_id = f"agent-{self.employee_id}-{uuid.uuid4().hex[:8]}"
        print(f"[EMS Agent] Logged in as {self.employee_name} ({self.employee_id})")
        return data

    def register(self):
        payload = {
            'agent_id': self.agent_id,
            'employee_id': self.employee_id,
            'computer_name': self.computer_name,
            'agent_version': '0.1.0',
            'consent_confirmed': bool(self.cfg.get('consent_confirmed', False)),
            'policy': self.policy,
        }
        return self.api_post('/api/agents/register', payload, timeout=8)

    def decide_status(self, frame_result, activity):
        # Priority: paused/manual inactive > camera unavailable > computer idle > smoothed vision status
        if not self.monitoring_active or self.paused:
            return 'computer_idle' if activity.is_idle else 'working_present', 0.4, 'monitoring_paused_local'

        if not frame_result.get('camera_available', False):
            return 'camera_unavailable', clamp01(frame_result.get('confidence', 0.95)), frame_result.get('metrics', {}).get('reason', 'camera_unavailable')

        # Add to smoothing window
        self.window.add(frame_result['status'], frame_result['confidence'], frame_result.get('metrics', {}))

        # If computer is idle for long and no face detected recently, report computer_idle.
        no_face_ratio = self.window.ratio(self.window_seconds, lambda r: r['status'] == 'no_person_detected')
        if activity.idle_seconds >= self.idle_threshold and no_face_ratio >= 0.6:
            return 'computer_idle', 0.8, 'no_input_and_no_face'

        # sleeping requires repeated observations
        sleep_consec = self.window.consecutive(lambda r: r['status'] == 'possibly_sleeping')
        sleep_ratio = self.window.ratio(self.window_seconds, lambda r: r['status'] == 'possibly_sleeping')
        if sleep_consec >= 2 and sleep_ratio >= 0.4:
            conf = min(0.9, 0.45 + (sleep_ratio * 0.4) + (sleep_consec * 0.03))
            return 'possibly_sleeping', clamp01(conf), 'repeated_eyes_closed_pattern'

        # phone usage requires repeated observations (conservative)
        phone_consec = self.window.consecutive(lambda r: r['status'] == 'possibly_using_mobile_phone')
        phone_ratio = self.window.ratio(self.window_seconds, lambda r: r['status'] == 'possibly_using_mobile_phone')
        if phone_consec >= 3 and phone_ratio >= 0.5:
            conf = min(0.8, 0.35 + (phone_ratio * 0.35) + (phone_consec * 0.02))
            return 'possibly_using_mobile_phone', clamp01(conf), 'repeated_phone_usage_heuristic'

        # away/no person
        away_ratio = self.window.ratio(self.window_seconds, lambda r: r['status'] in ('away_from_desk', 'no_person_detected'))
        away_consec = self.window.consecutive(lambda r: r['status'] in ('away_from_desk', 'no_person_detected'))
        if away_consec >= 2 and away_ratio >= 0.6:
            conf = min(0.9, 0.6 + away_ratio * 0.3)
            return 'no_person_detected', clamp01(conf), 'person_not_detected_repeatedly'

        # looking away
        look_ratio = self.window.ratio(self.window_seconds, lambda r: r['status'] == 'temporarily_looking_away')
        look_consec = self.window.consecutive(lambda r: r['status'] == 'temporarily_looking_away')
        if look_consec >= 2 and look_ratio >= 0.4:
            conf = min(0.85, 0.5 + look_ratio * 0.3)
            return 'temporarily_looking_away', clamp01(conf), 'looking_away_repeatedly'

        # default to majority
        maj_status, maj_conf, _ = self.window.majority(self.window_seconds)
        if maj_status:
            return maj_status, clamp01(maj_conf), 'majority_vote_window'
        return frame_result['status'], clamp01(frame_result['confidence']), frame_result.get('metrics', {}).get('reason', 'single_frame')

    def send_event(self, status, confidence, frame_result, activity, reason, snapshot_b64=None):
        metrics = (frame_result.get('metrics') or {}).copy()
        payload = {
            'agent_id': self.agent_id,
            'employee_id': self.employee_id,
            'status': status,
            'confidence': round(clamp01(confidence), 3),
            'observed_at': now_iso(),
            'camera_available': bool(frame_result.get('camera_available', False)),
            'monitoring_active': bool(self.monitoring_active and not self.paused),
            'paused': bool(self.paused),
            'computer_activity': {
                'idle_seconds': activity.idle_seconds,
                'active_window': '',
                'is_idle': activity.is_idle,
            },
            'details': {
                'reason': reason,
                'active_window': activity.active_window,
                'active_app': activity.active_app,
                'face_detected': metrics.get('face_detected'),
                'eyes_closed_ratio': round(self.window.ratio(self.window_seconds, lambda r: r.get('metrics',{}).get('eyes_closed')), 3),
                'looking_away_ratio': round(self.window.ratio(self.window_seconds, lambda r: r.get('metrics',{}).get('looking_away')), 3),
                'phone_detected_ratio': round(self.window.ratio(self.window_seconds, lambda r: r['status'] == 'possibly_using_mobile_phone'), 3),
                'consecutive_observations': self.window.consecutive(lambda r: r['status'] == status),
                'fps': metrics.get('fps'),
                'idle_seconds': activity.idle_seconds,
                'head_offset_ratio': metrics.get('head_offset_ratio'),
                'head_down_ratio': metrics.get('head_down_ratio'),
                'ear': metrics.get('ear'),
            }
        }
        if snapshot_b64:
            payload['snapshot_jpg_base64'] = snapshot_b64
        return self.api_post('/api/events', payload, timeout=8)

    def run(self):
        signal.signal(signal.SIGINT, self.stop)
        signal.signal(signal.SIGTERM, self.stop)

        print('[EMS Agent] Starting...')
        print(f'[EMS Agent] Server: {self.server}')
        try:
            self.login()
        except Exception as e:
            print(f'[EMS Agent] Login failed: {e}')
            return 2
        print(f'[EMS Agent] Agent id={self.agent_id}')
        if not self.cfg.get('consent_confirmed'):
            print('[EMS Agent] Consent not confirmed in config. Agent will not monitor.')
        if not self.policy.get('monitoring_enabled', True):
            print('[EMS Agent] Monitoring disabled by policy.')

        reg = None
        try:
            reg = self.register()
            self.consent_ok = bool(reg.get('consent_ok'))
            print(f"[EMS Agent] Registered. consent_ok={self.consent_ok}")
        except Exception as e:
            print(f"[EMS Agent] Registration failed: {e}")
            print('[EMS Agent] Will continue attempting to send events only after successful registration.')
            return 2

        if not self.consent_ok:
            print('[EMS Agent] Consent not recorded/confirmed. Exiting without monitoring.')
            return 3
        if not self.policy.get('monitoring_enabled', True):
            print('[EMS Agent] Policy disables monitoring. Exiting.')
            return 0

        self.monitoring_active = True
        self.activity.start()
        self.vision = VisionAnalyzer(camera_index=self.camera_index, show_preview=self.show_preview)
        try:
            self.vision.open()
            self.camera_available = True
        except Exception as e:
            self.camera_available = False
            print(f"[EMS Agent] Camera unavailable: {e}")
            # continue and report camera unavailable events

        next_sample = 0.0
        last_status_emit = 0.0
        last_camera_error_emit = 0.0
        try:
            while self.running:
                now = time.time()
                activity = self.activity.snapshot()

                frame_result = None
                if self.vision and self.camera_available and not self.paused:
                    frame_result = self.vision.analyze_frame()
                    if not frame_result.get('camera_available', True) or not frame_result.get('ok', False):
                        self.camera_available = False
                if frame_result is None:
                    frame_result = {
                        'ok': False,
                        'camera_available': self.camera_available and not self.paused,
                        'status': 'camera_unavailable' if (not self.camera_available) else 'no_person_detected',
                        'confidence': 0.9 if not self.camera_available else 0.5,
                        'metrics': {'reason': 'camera_unavailable_or_paused' if not self.camera_available else 'paused'},
                        'frame': None,
                    }
                    if self.paused:
                        frame_result['camera_available'] = False if not self.camera_available else True
                        frame_result['status'] = 'working_present' if not activity.is_idle else 'computer_idle'
                        frame_result['confidence'] = 0.4
                        frame_result['metrics'] = {'reason': 'paused_by_employee_preview_only', 'face_detected': None}

                status, conf, reason = self.decide_status(frame_result, activity)

                # Local preview (always local; no frames sent/stored)
                if self.vision and frame_result.get('frame') is not None:
                    lines = [
                        f"Employee: {self.employee_id}  Agent: {self.agent_id}",
                        f"Status estimate: {status} ({int(conf*100)}% confidence)",
                        f"Reason: {reason}",
                        f"Computer: {'idle' if activity.is_idle else 'active'} ({activity.idle_seconds:.0f}s idle)",
                        f"Camera: {'available' if frame_result.get('camera_available') else 'unavailable/paused'}  FPS: {(frame_result.get('metrics') or {}).get('fps','-')}",
                        "AI output is an estimate. Use multiple observations before action.",
                    ]
                    key = self.vision.render_preview(frame_result['frame'], lines, self.monitoring_active, self.paused, self.consent_ok)
                    if key == 'q':
                        print('[EMS Agent] Quit requested from preview window.')
                        self.running = False
                    elif key == 'p':
                        self.paused = not self.paused
                        self.window.clear()
                        print(f"[EMS Agent] {'Paused' if self.paused else 'Resumed'} by employee.")
                        # emit immediate state change
                        last_status_emit = 0
                else:
                    # no GUI loop; still allow Ctrl+C
                    pass

                # Send events on interval or on meaningful status change
                changed = status != self.last_sent_status
                due = now >= next_sample
                heartbeat_due = (now - last_status_emit) >= max(15.0, self.interval)
                camera_err_due = (status == 'camera_unavailable' and (now - last_camera_error_emit) >= 30.0)

                if due or changed or heartbeat_due or camera_err_due:
                    try:
                        snap = None
                        if self.policy.get('snapshot_storage') and (now - self.last_snapshot_at) >= self.snapshot_interval:
                            snap = self.encode_snapshot(frame_result.get('frame'))
                            if snap:
                                self.last_snapshot_at = now
                        resp = self.send_event(status, conf, frame_result, activity, reason, snapshot_b64=snap)
                        self.last_sent_status = status
                        self.last_sent_at = now
                        last_status_emit = now
                        if status == 'camera_unavailable':
                            last_camera_error_emit = now
                        if changed:
                            print(f"[EMS Agent] Sent status={status} conf={conf:.2f} reason={reason} alerts_opened={resp.get('alerts_opened')}")
                    except Exception as e:
                        print(f"[EMS Agent] Failed to send event: {e}")
                    next_sample = now + self.interval

                # If camera was unavailable, try reopen occasionally (transparent)
                if not self.camera_available and not self.paused and self.vision is not None:
                    # lightweight retry every ~10s
                    if int(now) % 10 == 0:
                        try:
                            self.vision.close()
                            self.vision = VisionAnalyzer(camera_index=self.camera_index, show_preview=self.show_preview)
                            self.vision.open()
                            self.camera_available = True
                            self.window.clear()
                            print('[EMS Agent] Camera reconnected.')
                        except Exception:
                            self.camera_available = False
                        time.sleep(1.0)

                time.sleep(0.2)
        finally:
            try:
                # send a final inactive/camera unavailable state on clean exit? no secret behavior; just stop.
                pass
            finally:
                self.activity.stop()
                if self.vision:
                    self.vision.close()
        print('[EMS Agent] Stopped.')
        return 0


def main():
    parser = argparse.ArgumentParser(description='Consent-based employee monitoring agent (local webcam + activity signals).')
    parser.add_argument('--config', default=os.path.join(os.path.dirname(__file__), 'config.json'), help='Path to config.json')
    args = parser.parse_args()
    config = load_config(args.config)
    app = AgentApp(config)
    raise SystemExit(app.run())


if __name__ == '__main__':
    main()
