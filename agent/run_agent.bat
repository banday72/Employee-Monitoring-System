@echo off
setlocal
cd /d %~dp0
if not exist .venv (
  py -3 -m venv .venv
)
call .venv\Scripts\activate
python -m pip install --upgrade pip >nul
pip install -r requirements.txt
if not exist config.json (
  copy config.example.json config.json >nul
  echo Created agent\config.json. Please review consent and employee settings before running.
)
python agent.py --config config.json
