#!/bin/bash
# Scheduler 실행 (2026-12-11). Dock의 Scheduler.app(AppleScript 앱)이 이 파일을 부른다. 직접 더블클릭해도 된다.
# 이미 켜져 있으면 브라우저만 열고, 아니면 서버(local_server.py, 127.0.0.1:9999)를 켠 뒤 브라우저를 연다. 끄기는 화면의 [프로그램 종료].
cd "$(dirname "$0")" || exit 1
PORT=9999
URL="http://127.0.0.1:$PORT/index.html"

openurl() {
  if [ -d "/Applications/Google Chrome.app" ]; then open -a "Google Chrome" "$URL"
  elif [ -d "/Applications/Microsoft Edge.app" ]; then open -a "Microsoft Edge" "$URL"
  else open "$URL"; fi
}

if lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
  openurl
  exit 0
fi

(sleep 1 && openurl) &
exec /usr/bin/python3 local_server.py </dev/null >/tmp/scheduler_srv.log 2>&1
