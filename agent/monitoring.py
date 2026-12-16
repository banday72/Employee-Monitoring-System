import time
import threading
from collections import deque
from dataclasses import dataclass

try:
    from pynput import mouse, keyboard
except Exception:  # optional dependency at runtime
    mouse = None
    keyboard = None

try:
    import ctypes
    from ctypes import wintypes
except Exception:
    ctypes = None
    wintypes = None


def default_active_window():
    if ctypes is None or wintypes is None:
        return '', ''
    try:
        user32 = ctypes.windll.user32
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return '', ''
        length = user32.GetWindowTextLengthW(hwnd)
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        title = buf.value or ''
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        app = ''
        try:
            import psutil
            app = psutil.Process(pid.value).name()
        except Exception:
            pass
        return title, app
    except Exception:
        return '', ''


@dataclass
class ActivitySnapshot:
    idle_seconds: float
    is_idle: bool
    last_input_at: float
    active_window: str = ''
    active_app: str = ''


class ActivityMonitor:
    """Tracks local user input activity (no key content captured)."""
    def __init__(self, idle_threshold_seconds=60):
        self.idle_threshold_seconds = idle_threshold_seconds
        self._last_input_at = time.time()
        self._lock = threading.Lock()
        self._listeners = []
        self._running = False

    def _bump(self, *_args, **_kwargs):
        with self._lock:
            self._last_input_at = time.time()

    def start(self):
        if self._running:
            return
        self._running = True
        if mouse is not None:
            try:
                ml = mouse.Listener(on_move=self._bump, on_click=self._bump, on_scroll=self._bump)
                ml.daemon = True
                ml.start()
                self._listeners.append(ml)
            except Exception:
                pass
        if keyboard is not None:
            try:
                kl = keyboard.Listener(on_press=self._bump)
                kl.daemon = True
                kl.start()
                self._listeners.append(kl)
            except Exception:
                pass

    def stop(self):
        self._running = False
        for l in self._listeners:
            try:
                l.stop()
            except Exception:
                pass
        self._listeners = []

    def snapshot(self):
        with self._lock:
            last = self._last_input_at
        idle = max(0.0, time.time() - last)
        title, app = default_active_window()
        return ActivitySnapshot(idle_seconds=round(idle, 1), is_idle=idle >= self.idle_threshold_seconds, last_input_at=last, active_window=title, active_app=app)


class ObservationWindow:
    """Smooths noisy per-frame AI outputs over time."""
    def __init__(self, maxlen=20):
        self.items = deque(maxlen=maxlen)

    def add(self, status, confidence, metrics=None):
        self.items.append({
            'ts': time.time(),
            'status': status,
            'confidence': float(confidence),
            'metrics': metrics or {}
        })

    def clear(self):
        self.items.clear()

    def _recent(self, seconds):
        cutoff = time.time() - seconds
        return [i for i in self.items if i['ts'] >= cutoff]

    def majority(self, seconds):
        recent = self._recent(seconds)
        if not recent:
            return None, 0.0, 0
        counts = {}
        conf_sum = {}
        for r in recent:
            s = r['status']
            counts[s] = counts.get(s, 0) + 1
            conf_sum[s] = conf_sum.get(s, 0.0) + r['confidence']
        status = max(counts, key=counts.get)
        return status, conf_sum[status] / counts[status], counts[status]

    def ratio(self, seconds, predicate):
        recent = self._recent(seconds)
        if not recent:
            return 0.0
        match = sum(1 for r in recent if predicate(r))
        return match / len(recent)

    def consecutive(self, predicate):
        n = 0
        for r in reversed(self.items):
            if predicate(r):
                n += 1
            else:
                break
        return n

    def duration_seconds(self, predicate):
        # consecutive duration from end
        items = list(self.items)
        if not items:
            return 0.0
        count = 0
        start_ts = None
        for r in reversed(items):
            if predicate(r):
                count += 1
                start_ts = r['ts']
            else:
                break
        if count < 2 or start_ts is None:
            return 0.0
        return max(0.0, items[-1]['ts'] - start_ts)

    def latest(self):
        return self.items[-1] if self.items else None
