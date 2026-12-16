import time
import math

try:
    import cv2
except Exception:
    cv2 = None

try:
    import mediapipe as mp
except Exception:
    mp = None


class VisionAnalyzer:
    """Webcam-based presence/attention estimator.

    Notes:
    - Outputs are probabilistic estimates, not proof of behavior.
    - Uses temporal smoothing in the agent loop before emitting events/alerts.
    """

    def __init__(self, camera_index=0, show_preview=True):
        self.camera_index = camera_index
        self.show_preview = show_preview
        self.cap = None
        self.face_mesh = None
        self.mp_face_mesh = None
        self._last_frame_ts = None
        self._fps = 0.0
        self.phone_model = None  # optional (not loaded by default)

    def open(self):
        if cv2 is None:
            raise RuntimeError('opencv-python is not installed')
        self.cap = cv2.VideoCapture(self.camera_index, cv2.CAP_DSHOW)
        if not self.cap or not self.cap.isOpened():
            # retry default backend
            self.cap = cv2.VideoCapture(self.camera_index)
        if not self.cap or not self.cap.isOpened():
            raise RuntimeError(f'Unable to open webcam index {self.camera_index}')
        if mp is not None:
            self.mp_face_mesh = mp.solutions.face_mesh
            self.face_mesh = self.mp_face_mesh.FaceMesh(
                max_num_faces=1,
                refine_landmarks=True,
                min_detection_confidence=0.5,
                min_tracking_confidence=0.5,
            )
        return True

    def close(self):
        try:
            if self.face_mesh:
                self.face_mesh.close()
        except Exception:
            pass
        try:
            if self.cap:
                self.cap.release()
        except Exception:
            pass
        if cv2 is not None:
            try:
                cv2.destroyAllWindows()
            except Exception:
                pass

    def _ear(self, landmarks, idxs, w, h):
        # Eye aspect ratio using 6 landmarks
        pts = []
        for i in idxs:
            lm = landmarks[i]
            pts.append((lm.x * w, lm.y * h))
        p1, p2, p3, p4, p5, p6 = pts
        def dist(a,b): return math.hypot(a[0]-b[0], a[1]-b[1])
        vert = dist(p2,p6) + dist(p3,p5)
        horiz = dist(p1,p4)
        if horiz == 0:
            return 0.0
        return vert / (2.0 * horiz)

    def _head_pose_away(self, landmarks, w, h):
        # Simple heuristic using nose vs eye/cheek x positions.
        nose = landmarks[1]
        left_eye_outer = landmarks[33]
        right_eye_outer = landmarks[263]
        left_cheek = landmarks[234]
        right_cheek = landmarks[454]
        nose_x = nose.x * w
        mid_x = ((left_eye_outer.x + right_eye_outer.x) / 2.0) * w
        face_width = max(1.0, (right_cheek.x - left_cheek.x) * w)
        offset_ratio = (nose_x - mid_x) / face_width  # negative left, positive right
        # vertical: nose relative to eyes/chin
        eye_y = ((left_eye_outer.y + right_eye_outer.y) / 2.0) * h
        chin_y = landmarks[152].y * h
        nose_y = nose.y * h
        face_height = max(1.0, chin_y - eye_y)
        down_ratio = (nose_y - eye_y) / face_height
        looking_away = abs(offset_ratio) > 0.12 or down_ratio > 0.78 or down_ratio < 0.20
        return looking_away, float(offset_ratio), float(down_ratio)

    def analyze_frame(self):
        if self.cap is None:
            raise RuntimeError('Camera not opened')
        ok, frame = self.cap.read()
        ts = time.time()
        if not ok or frame is None:
            return {
                'ok': False,
                'camera_available': False,
                'status': 'camera_unavailable',
                'confidence': 0.95,
                'metrics': {'reason': 'frame_read_failed'},
                'frame': None,
            }

        # FPS
        if self._last_frame_ts is not None:
            dt = ts - self._last_frame_ts
            if dt > 0:
                inst = 1.0 / dt
                self._fps = (self._fps * 0.8 + inst * 0.2) if self._fps else inst
        self._last_frame_ts = ts

        h, w = frame.shape[:2]
        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        face_detected = False
        eyes_closed = False
        looking_away = False
        ear = None
        offset_ratio = 0.0
        down_ratio = 0.0

        if self.face_mesh is not None:
            res = self.face_mesh.process(rgb)
            if res.multi_face_landmarks:
                face_detected = True
                lm = res.multi_face_landmarks[0].landmark
                # left/right eye EAR indices for mediapipe face mesh
                left_ear = self._ear(lm, [33, 160, 158, 133, 153, 144], w, h)
                right_ear = self._ear(lm, [362, 385, 387, 263, 373, 380], w, h)
                ear = (left_ear + right_ear) / 2.0
                eyes_closed = ear < 0.18
                looking_away, offset_ratio, down_ratio = self._head_pose_away(lm, w, h)

                # draw minimal landmarks for local preview (no storage)
                if self.show_preview:
                    nose = lm[1]
                    cx, cy = int(nose.x*w), int(nose.y*h)
                    cv2.circle(frame, (cx,cy), 2, (0,255,0), -1)
                    cv2.rectangle(frame, (int(lm[234].x*w), int(lm[10].y*h)), (int(lm[454].x*w), int(lm[152].y*h)), (0,180,255), 1)
        else:
            # fallback: basic face detector
            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            detector = cv2.CascadeClassifier(cv2.data.haarcascades + 'haarcascade_frontalface_default.xml')
            faces = detector.detectMultiScale(gray, 1.2, 5, minSize=(80,80))
            face_detected = len(faces) > 0
            if self.show_preview:
                for (x,y,fw,fh) in faces[:1]:
                    cv2.rectangle(frame,(x,y),(x+fw,y+fh),(0,180,255),1)

        # Phone detection heuristic (conservative): when face present but turned strongly away/down with one-sided offset,
        # mark as possible phone usage candidate with LOW confidence; temporal smoothing decides final label.
        # This avoids claiming certainty from a single frame.
        phone_candidate = False
        phone_score = 0.0
        if face_detected and looking_away:
            # stronger side turn or downward glance often correlates with phone glance; still ambiguous.
            side = min(1.0, abs(offset_ratio) / 0.25)
            down = min(1.0, max(0.0, (down_ratio - 0.65) / 0.2))
            phone_score = max(side * 0.6, down * 0.5)
            phone_candidate = phone_score >= 0.35

        # Determine per-frame candidate status (agent will smooth over time)
        if not face_detected:
            status = 'no_person_detected'
            confidence = 0.75
            reason = 'no_face_detected'
        elif eyes_closed:
            status = 'possibly_sleeping'
            confidence = 0.55 if ear is not None and ear < 0.16 else 0.45
            reason = 'eyes_closed_pattern'
        elif phone_candidate:
            status = 'possibly_using_mobile_phone'
            confidence = 0.35 + min(0.25, phone_score * 0.25)
            reason = 'face_turned_away_phone_heuristic'
        elif looking_away:
            status = 'temporarily_looking_away'
            confidence = 0.6
            reason = 'gaze_or_head_away'
        else:
            status = 'working_present'
            confidence = 0.8 if self.face_mesh is not None else 0.65
            reason = 'face_present_and_oriented'

        metrics = {
            'face_detected': face_detected,
            'eyes_closed': eyes_closed,
            'looking_away': looking_away,
            'ear': round(ear, 4) if ear is not None else None,
            'head_offset_ratio': round(offset_ratio, 4),
            'head_down_ratio': round(down_ratio, 4),
            'phone_candidate': phone_candidate,
            'phone_score': round(phone_score, 4),
            'fps': round(self._fps, 2),
            'reason': reason,
        }
        return {
            'ok': True,
            'camera_available': True,
            'status': status,
            'confidence': round(confidence, 3),
            'metrics': metrics,
            'frame': frame,
        }

    def render_preview(self, frame, lines, monitoring_active, paused, consent_ok):
        if not self.show_preview or frame is None or cv2 is None:
            return
        view = frame.copy()
        h, w = view.shape[:2]
        overlay_h = 20 + 22 * len(lines)
        cv2.rectangle(view, (0,0), (w, min(h, overlay_h)), (20,20,20), -1)
        y = 22
        header = 'Monitoring ACTIVE (consent-based)' if monitoring_active and consent_ok and not paused else (
            'Monitoring PAUSED by employee' if paused else 'Monitoring INACTIVE')
        color = (0,220,0) if monitoring_active and consent_ok and not paused else (0,215,255)
        cv2.putText(view, header, (10,y), cv2.FONT_HERSHEY_SIMPLEX, 0.6, color, 2, cv2.LINE_AA)
        y += 24
        for line in lines[:8]:
            cv2.putText(view, line, (10,y), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (230,230,230), 1, cv2.LINE_AA)
            y += 22
        cv2.putText(view, 'Keys: [p] pause/resume  [q] quit', (10, h-12), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (180,220,255), 1, cv2.LINE_AA)
        cv2.imshow('Employee Monitoring Agent (Local Preview)', view)
        key = cv2.waitKey(1) & 0xFF
        return chr(key) if key != 255 else None
