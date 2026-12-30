document.addEventListener('DOMContentLoaded', () => {
    // --- PWA Service Worker Registration ---
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('./sw.js').catch(err => console.log('SW 등록 실패:', err));
    }

    // --- State Management ---
    const STORAGE_KEY = 'giga_scheduler_v3_data';
    let currentDate = new Date();
    let selectedDateStr = null;
    let data = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
    // 설정 데이터 구조 보장 (기존 데이터 유지하며 부족한 필드만 채움)
    if (!data._config) data._config = {};
    if (data._config.vacationBudget === undefined) data._config.vacationBudget = 0;
    
    let holidays = window.KOREA_HOLIDAYS || {}; 
    let isSyncEnabled = false;
    let currentUser = null;
    let currentDbRef = null;
    let firebaseInitialized = false;
    
    // --- Utility: 데이터 병합 함수 (타임스탬프 기반) ---
    function mergeData(local, remote) {
        if (!remote) return local;
        const merged = { ...local };
        for (const key in remote) {
            if (!local[key]) {
                merged[key] = remote[key];
            } else {
                // 타임스탬프 기준으로 어느 쪽이 더 최신인지 판단
                const localT = local[key].updatedAt || 0;
                const remoteT = remote[key].updatedAt || 0;
                if (remoteT >= localT) {
                    merged[key] = remote[key];
                }
            }
        }
        return merged;
    }

    // --- 근무시간 기본값 (2026-12-09 사용자): 기록이 없는 평일에 회색으로 보이는 시무·종무 ---
    // 처음 값은 FutureLink 엑셀(근무시간 시트)의 시무·종무 수식과 같다:
    //  시무: 월 11:00 · 화~목 09:00 · 금 08:00. 전날(근무일)이 출장·휴가·휴가(4h)·공가·병가·봉사·최소근로·휴일이면 11:00(월요일은 그대로 11:00)
    //  종무: 22:00. 금요일은 시무+4:00. 다음 날(근무일)이 출장·휴가·휴가(4h)·공가·병가·최소근로·휴일이면 시무+4:00(봉사는 아님)
    // 종무 쪽은 '+4:00'이면 시무로부터 4시간 뒤, '16:00'이면 그 시각이다. 설정은 data._config.work에 저장한다(Firebase로 같이 맞춰짐).
    // 값이 비어 있는 것은 '-'로 저장한다(비어 있는 글자가 서버에서 사라져 처음 값이 되살아나는 일을 막으려고).
    // --- 쉬는 날(회사 휴일) 설정 (2026-12-09 사용자): 공휴일 달력에 없는 날. 처음 값은 근로자의 날(매년 5/1)과 연구원 창립기념일(매년 11월 넷째 주 월요일) ---
    // 공휴일처럼 취급한다: 칸이 빨간 바탕, 기록이 없으면 근태 '휴일'+이름, 목표 근로시간에서 빠짐, 기본 시각 없음.
    // 규칙 목록은 data._config.customHolidaysJson(글자)에 저장한다. 목록이 비어 있어도 서버에서 사라지지 않게 글자로 둔다.
    const CH_DEFAULT = [
        { name: '근로자의 날', kind: 'date', m: 5, d: 1 },
        { name: '연구원 창립기념일', kind: 'nth', m: 11, n: 4, w: 1 }
    ];
    const WORK_WEEK_KEYS = { 1: 'mon', 2: 'tue', 3: 'wed', 4: 'thu', 5: 'fri' };
    const WORK_TYPES = ['출장', '휴가', '휴가(4h)', '공가', '병가', '봉사', '최소근로', '휴일', '제외'];
    const WORK_DEFAULT = {
        week: { mon: { in: '11:00', out: '22:00' }, tue: { in: '09:00', out: '22:00' }, wed: { in: '09:00', out: '22:00' }, thu: { in: '09:00', out: '22:00' }, fri: { in: '08:00', out: '+4:00' } },
        rules: {
            '출장': { nextIn: '11:00', prevOut: '+4:00' }, '휴가': { nextIn: '11:00', prevOut: '+4:00' }, '휴가(4h)': { nextIn: '11:00', prevOut: '+4:00' },
            '공가': { nextIn: '11:00', prevOut: '+4:00' }, '병가': { nextIn: '11:00', prevOut: '+4:00' }, '봉사': { nextIn: '11:00', prevOut: '-' },
            '최소근로': { nextIn: '11:00', prevOut: '+4:00' }, '휴일': { nextIn: '11:00', prevOut: '+4:00' }, '제외': { nextIn: '-', prevOut: '-' }
        }
    };

    // --- Firebase Initialization (Auth + Authenticated User DB) ---
    const firebaseConfig = {
        apiKey: "AIzaSyDBNK7dYYYTW4M_OSq4UtcskZG79zdSqg0",
        authDomain: "realtime-database-1c2ae.firebaseapp.com",
        databaseURL: "https://realtime-database-1c2ae-default-rtdb.asia-southeast1.firebasedatabase.app"
    };

    const syncStatusIndicator = document.getElementById('sync-status-indicator');

    function updateSyncStatus(status) {
        if (!syncStatusIndicator) return;
        switch(status) {
            case 'connected':
                syncStatusIndicator.style.background = '#10b981'; // 녹색: 성공
                syncStatusIndicator.title = '동기화 연결됨';
                break;
            case 'connecting':
                syncStatusIndicator.style.background = '#f59e0b'; // 노란색: 연결 중
                syncStatusIndicator.title = '서버 연결 중...';
                break;
            case 'error':
                syncStatusIndicator.style.background = '#ef4444'; // 빨간색: 오류
                syncStatusIndicator.title = '연결 지연/오류 (네트워크 또는 권한 확인)';
                break;
            default:
                syncStatusIndicator.style.background = '#94a3b8'; // 회색: 미설정
                syncStatusIndicator.title = '로그인 필요';
        }
    }

    function detachUserSync() {
        if (currentDbRef) {
            currentDbRef.off();
            currentDbRef = null;
        }
        isSyncEnabled = false;
    }

    function attachUserSync(uid) {
        detachUserSync();
        isSyncEnabled = true;
        updateSyncStatus('connecting');

        const dbRef = firebase.database().ref('users/' + uid);
        currentDbRef = dbRef;

        // 최초 1회: 원격과 로컬을 병합하고, 원격에 없는 로컬 데이터는 업로드 보장
        dbRef.once('value').then(snap => {
            const remoteData = snap.val();
            if (remoteData) {
                const merged = mergeData(data, remoteData);
                const mergedStr = JSON.stringify(merged);
                if (mergedStr !== JSON.stringify(data)) {
                    data = merged;
                    localStorage.setItem(STORAGE_KEY, mergedStr);
                    render();
                }
                if (mergedStr !== JSON.stringify(remoteData)) {
                    dbRef.set(data).catch(err => console.error('초기 병합 업로드 실패:', err));
                }
            } else if (Object.keys(data).length > 0) {
                dbRef.set(data).catch(err => console.error('초기 데이터 업로드 실패:', err));
            }
            updateSyncStatus('connected');
        }).catch(err => {
            console.error('Firebase 초기 읽기 오류:', err);
            updateSyncStatus('error');
        });

        // 실시간 원격 데이터 수신 로직 (tombstone 방식)
        dbRef.on('value', (snapshot) => {
            const remoteData = snapshot.val();
            if (remoteData) {
                console.log('클라우드 데이터 수신 및 병합...');
                const prevDataStr = JSON.stringify(data);
                data = mergeData(data, remoteData);
                if (JSON.stringify(data) !== prevDataStr) {
                    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
                    render();
                }
            }
            updateSyncStatus('connected');
        }, (error) => {
            console.error('Firebase 읽기 권한 오류:', error);
            updateSyncStatus('error');
        });
    }

    function updateAuthUI(user) {
        if (!authLoggedOutBox || !authLoggedInBox) return;
        if (user) {
            authLoggedOutBox.style.display = 'none';
            authLoggedInBox.style.display = 'block';
            authUserEmailEl.textContent = `✅ 로그인됨: ${user.email}`;
            authLoginBtn.style.display = 'none';
            authLogoutBtn.style.display = 'inline-flex';
        } else {
            authLoggedOutBox.style.display = 'block';
            authLoggedInBox.style.display = 'none';
            authLoginBtn.style.display = 'inline-flex';
            authLogoutBtn.style.display = 'none';
        }
    }

    function initFirebase() {
        if (firebaseInitialized) return;
        console.log('Firebase 연결 시도...');
        if (!window.firebase || !firebase.auth || !firebase.database) {
            console.warn('Firebase SDK 기다리는 중...');
            setTimeout(initFirebase, 500);
            return;
        }

        if (!firebase.apps.length) {
            try {
                firebase.initializeApp(firebaseConfig);
            } catch (err) {
                console.error('Firebase 초기화 오류:', err);
                updateSyncStatus('error');
                return;
            }
        }
        firebaseInitialized = true;

        firebase.database().ref(".info/connected").on("value", (snap) => {
            if (!currentUser) return;
            if (snap.val() === true) {
                updateSyncStatus('connected');
            } else {
                updateSyncStatus('connecting');
            }
        });

        firebase.auth().onAuthStateChanged((user) => {
            currentUser = user;
            updateAuthUI(user);
            if (user) {
                console.log('인증됨:', user.email);
                attachUserSync(user.uid);
            } else {
                console.log('미로그인 상태');
                detachUserSync();
                updateSyncStatus('default');
            }
        });
    }

    // --- DOM Elements ---
    const calendarBody = document.getElementById('calendar-body');
    const calendarTitle = document.getElementById('calendar-title');
    const prevMonthBtn = document.getElementById('prev-month');
    const nextMonthBtn = document.getElementById('next-month');
    


    // Sync & Auth UI Elements
    const syncSettingsBtn = document.getElementById('sync-settings-btn');
    const syncModal = document.getElementById('sync-modal');
    const authLoggedOutBox = document.getElementById('auth-logged-out-box');
    const authLoggedInBox = document.getElementById('auth-logged-in-box');
    const authEmailInput = document.getElementById('auth-email');
    const authPasswordInput = document.getElementById('auth-password');
    const authUserEmailEl = document.getElementById('auth-user-email');
    const authLoginBtn = document.getElementById('auth-login-btn');
    const authLogoutBtn = document.getElementById('auth-logout-btn');
    const syncModalClose = document.getElementById('sync-modal-close');
    
    // File Sync UI Elements
    const btnExport = document.getElementById('btn-export');
    const btnImportTrigger = document.getElementById('btn-import-trigger');
    const inputFileImport = document.getElementById('input-file-import');

    const inputVacationBudget = document.getElementById('input-vacation-budget');
    const btnVacationSave = document.getElementById('btn-vacation-save');
    const vacationTotalEl = document.getElementById('vacation-total');
    const vacationRemainingEl = document.getElementById('vacation-remaining');
    const btnVacationDetail = document.getElementById('btn-vacation-detail');
    const vacationModal = document.getElementById('vacation-modal');
    const vacationModalTitle = document.getElementById('vacation-modal-title');
    const vacationList = document.getElementById('vacation-list');
    const vacationModalClose = document.getElementById('vacation-modal-close');

    // --- Helper Functions ---

    function getLocalDateString(date) {
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const d = String(date.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }

    function normalizeTime(val) {
        if (!val) return null;
        val = val.replace(/[^0-9]/g, ''); 
        if (val.length === 1) val = '0' + val + '00'; 
        if (val.length === 2) val = val + '00'; 
        if (val.length === 3) val = '0' + val; 
        if (val.length === 4) {
            const h = parseInt(val.substring(0, 2));
            const m = parseInt(val.substring(2, 4));
            if (h >= 0 && h < 24 && m >= 0 && m < 60) {
                return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
            }
        }
        return "INVALID";
    }

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    const WEEKDAY_KO = ['일', '월', '화', '수', '목', '금', '토'];

    // --- 프로그램 종료 (2026-12-11 사용자 요청): 이 맥의 로컬 서버(127.0.0.1·localhost)에서 열었을 때만 단추를 보인다. 두 번 눌러야 꺼진다 ---
    (function initQuit() {
        const btn = document.getElementById('btnQuit'), label = document.getElementById('quitLabel');
        if (!btn || !['127.0.0.1', 'localhost'].includes(location.hostname)) return;
        btn.hidden = false;
        let armed = false, timer = null;
        btn.addEventListener('click', async () => {
            if (!armed) {
                armed = true; label.textContent = '한 번 더 누르면 종료'; btn.classList.add('arm');
                clearTimeout(timer);
                timer = setTimeout(() => { armed = false; label.textContent = '프로그램 종료'; btn.classList.remove('arm'); }, 3000);
                return;
            }
            armed = false;
            try { await fetch('/api/shutdown', { method: 'POST' }); } catch (e) { /* 서버가 먼저 끊겨도 종료로 본다 */ }
            document.body.innerHTML = `<div class="bye">
                <div class="bye-ic">✅</div>
                <h1>프로그램이 완전히 종료되었습니다</h1>
                <p>백그라운드 서버가 깨끗하게 꺼졌습니다. 이 브라우저 탭(창)을 닫으셔도 됩니다.</p>
                <div class="bye-tip">💡 다음에 다시 사용하실 때는 Dock의 <strong>Scheduler</strong> 앱을 클릭하시면 언제든 다시 열립니다.</div></div>`;
            setTimeout(() => { try { window.close(); } catch (e) {} }, 800);   // 종료하면 창도 닫기(서버가 크롬 탭을 닫는 것의 보조. 2026-12-17)
        });
    })();

    // --- 화면 밝기 (MyFit과 같은 방식: 밝게 / 어둡게 / 자동) ---
    const THEME_KEY = 'scheduler_theme_pref';
    function applyTheme(pref) {
        const dark = pref === 'dark' || (pref === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
        document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
        document.documentElement.setAttribute('data-theme-pref', pref);
        document.querySelectorAll('#themeSwitch button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.pref === pref)));
    }
    (function initTheme() {
        applyTheme(document.documentElement.getAttribute('data-theme-pref') || 'light');
        document.querySelectorAll('#themeSwitch button').forEach(b => b.addEventListener('click', () => {
            try { localStorage.setItem(THEME_KEY, b.dataset.pref); } catch (e) {}
            applyTheme(b.dataset.pref);
        }));
        if (window.matchMedia) {
            window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
                if (document.documentElement.getAttribute('data-theme-pref') === 'auto') applyTheme('auto');
            });
        }
    })();

    function formatTimeForUI(isoTime) {
        if (!isoTime || isoTime === "INVALID") return '';
        return isoTime.substring(0, 5);
    }

    // --- Holiday Engine (내장 데이터 사용으로 전환) ---
    function fetchHolidays(year) {
        // 이미 내장 데이터가 로드되어 있으므로 별도 패치 불필요
        console.log(`${year}년 공휴일 연동 중... (Google Calendar 기준)`);
    }

    // --- Calculation Engine ---

    // 근태가 이것이면 인정 시간은 근태가 정한다(시각으로 계산하지 않음)
    const ACK_FIXED_TYPES = ['출장', '휴가', '공가', '병가', '휴일', '봉사', '봉사(4.5h)', '휴가(4h)', '반차', '최소근로'];
    const WORK_FROM = 360, WORK_TO = 1320;   // 근무 인정 시간대 6:00~22:00 (2026-12-11 사용자)
    const timeOk = t => typeof t === 'string' && /^\d{2}:\d{2}/.test(t);
    const toMin = t => parseInt(t.substring(0, 2), 10) * 60 + parseInt(t.substring(3, 5), 10);   // 시각은 분 단위로 자름
    /** 시각으로 세는 근무일의 일한 시간(분, 6:00~22:00로 자른 뒤 시무~종무). 고정 근태이거나 시각이 없으면 null */
    function workSpanMinutes(entry) {
        if (!entry || ACK_FIXED_TYPES.includes(entry.type || '')) return null;
        if (!timeOk(entry.clockIn) || !timeOk(entry.clockOut)) return null;
        const inM = Math.max(toMin(entry.clockIn), WORK_FROM), outM = Math.min(toMin(entry.clockOut), WORK_TO);
        return Math.max(0, outM - inM);
    }
    const ACK_ADJUST_MAX = 30;   // 보정은 ±30분까지
    const ackAdjustOf = entry => { const v = Math.round(Number(entry && entry.ackAdjust)); return isFinite(v) ? Math.max(-ACK_ADJUST_MAX, Math.min(ACK_ADJUST_MAX, v)) : 0; };
    /** 일한 시간이 4시간 미만으로 시무·종무가 잡힌 날(경고 표시용) */
    const isShortWork = entry => { const m = workSpanMinutes(entry); return m !== null && m < 240; };

    function calculateAcknowledgedTime(dateStr, entry) {
        if (!entry) return 0;
        const type = entry.type || '';
        const hasTimes = timeOk(entry.clockIn) && timeOk(entry.clockOut);
        // FutureLink가 보낸 인정 시간(초)은 고정 근태이거나 시각이 없는 날에만 쓴다.
        // 시각이 있는 근무일은 아래 규칙으로 직접 계산한다(엑셀 수식의 9시·4시간 하한 규칙은 틀린 규칙이라 따르지 않음, 2026-12-11 사용자).
        if (typeof entry.ackSeconds === 'number' && (ACK_FIXED_TYPES.includes(type) || !hasTimes)) return entry.ackSeconds;

        if (['출장', '휴가', '공가', '병가'].includes(type)) return 8 * 3600;
        if (type === '휴일') return 0; // 휴일은 목표 시간에서 차감되므로 인정 시간은 0
        if (type === '봉사' || type === '봉사(4.5h)') return 4.5 * 3600;
        if (type === '휴가(4h)' || type === '반차') return 4 * 3600;
        if (type === '최소근로') return 0;

        const e = workSpanMinutes(entry);
        if (e === null || e <= 0) return 0;
        // 규칙(2026-12-11 사용자): 실제 일한 시간을 센다. 출근 시각은 상관없고 근무 시간대는 6:00~22:00.
        // 4시간 근무마다 30분 휴게 → 4.5시간(270분) 한 덩이에서 앞 4시간만 인정, 뒤 30분은 휴게.
        // 09:00~13:29·13:30 모두 4:00, 09:00~18:00 = 8:00, 4.5시간 미만은 일한 시간 그대로(08:30~12:00 = 3:30).
        const ackM = 240 * Math.floor(e / 270) + Math.min(e % 270, 240);
        // 회사는 초 단위로 세서 앱 값과 ±1~2분 다를 수 있다 → 날마다 1분 단위로 보정(entry.ackAdjust, 분). 시각을 고치면 보정은 지운다.
        return Math.max(0, ackM + ackAdjustOf(entry)) * 60;
    }

    // 시무는 6:00 이전이면 6:00, 종무는 22:00 이후(자정을 넘긴 새벽 시각 포함)면 22:00으로 (2026-12-11 사용자). 'HH:MM:00' 꼴을 받는다.
    function clampWorkTimes(ci, co) {
        const notes = [];
        if (timeOk(ci) && toMin(ci) < WORK_FROM) { notes.push(`시무 ${ci.substring(0, 5)} → 06:00`); ci = '06:00:00'; }
        if (timeOk(co) && (toMin(co) > WORK_TO || toMin(co) < WORK_FROM)) { notes.push(`종무 ${co.substring(0, 5)} → 22:00`); co = '22:00:00'; }
        return { ci, co, notes };
    }
    function clampMsg(notes) { return `근무 시간대는 6:00~22:00입니다. ${notes.join(', ')}로 바꿨습니다.`; }

    // --- Core Logic ---

    // (중복 선언 방지를 위해 하단으로 통합 이동됨)

    function calculateStats() {
        let totalSeconds = 0;
        let targetWeekdays = 0;
        let holidayInWeekdays = 0;
        
        const year = currentDate.getFullYear();
        const month = currentDate.getMonth();

        // 공휴일 미리 가져오기
        fetchHolidays(year);

        const lastDayOfMonth = new Date(year, month + 1, 0).getDate();
        for (let d = 1; d <= lastDayOfMonth; d++) {
            const date = new Date(year, month, d);
            const dayOfWeek = date.getDay();
            const dateStr = getLocalDateString(date);
            
            if (dayOfWeek >= 1 && dayOfWeek <= 5) { // 평일(월-금)
                targetWeekdays++;
                
                const isManualHoliday = data[dateStr] && (data[dateStr].type === '휴일' || data[dateStr].type === '제외');
                const isAutoHoliday = holidayName(dateStr);   // 공휴일 달력 + 설정의 쉬는 날(근로자의 날, 창립기념일 등)

                if (isManualHoliday || isAutoHoliday) {
                    holidayInWeekdays++;
                }
            }
        }

        const baseH = (targetWeekdays - holidayInWeekdays) * 8;

        // 2. Calculate Actual Accumulated Time
        Object.keys(data).forEach(dateStr => {
            const [y, m, d] = dateStr.split('-').map(Number);
            if (y === year && (m - 1) === month) {
                totalSeconds += calculateAcknowledgedTime(dateStr, data[dateStr]);
            }
        });

        monthSums = { base: baseH, total: totalSeconds };
        renderBalanceBar();
        drawSky();

        // 4. Calculate Vacation Stats
        calculateVacationStats();
    }

    // --- 연차 리셋 일자 (2026-12-09 사용자): 매년 이 날부터 새로 센다. 기본 1월 1일(예전 동작과 같음) ---
    const pad2 = (n) => String(n).padStart(2, '0');
    function resetMD() {
        const c = data._config || {};
        const m = Number(c.vacationResetMonth), d = Number(c.vacationResetDay);
        return { m: (m >= 1 && m <= 12) ? m : 1, d: (d >= 1 && d <= 31) ? d : 1 };
    }
    function resetDateIn(year) {   // 그 해의 리셋 날짜(2월 30일 같은 날은 그 달 마지막 날로)
        const { m, d } = resetMD();
        return `${year}-${pad2(m)}-${pad2(Math.min(d, new Date(year, m, 0).getDate()))}`;
    }
    // 보고 있는 달의 끝 날짜까지 쓴 휴가를 세는 기간: 그 날 이전의 가장 가까운 리셋 일자부터 보는 달 끝까지
    function vacationPeriod(year, month0) {
        const end = `${year}-${pad2(month0 + 1)}-${pad2(new Date(year, month0 + 1, 0).getDate())}`;
        let start = resetDateIn(year);
        if (start > end) start = resetDateIn(year - 1);
        return { start, end };
    }

    function calculateVacationStats() {
        if (!vacationTotalEl || !vacationRemainingEl) return;

        let usedDays = 0;
        let details = []; // 디버깅 상세 내역
        const currentYear = currentDate.getFullYear();
        const currentMonth = currentDate.getMonth(); // 0(1월) ~ 11(12월)
        const period = vacationPeriod(currentYear, currentMonth);
        const descEl = document.getElementById('vacation-total-desc');
        if (descEl) { const r = resetMD(); descEl.textContent = `이월분 포함 · 리셋 ${r.m}/${r.d}`; }

        Object.keys(data).forEach(dateStr => {
            if (dateStr.startsWith('_')) return;

            const [y, m, d] = dateStr.split('-').map(Number);
            // 리셋 일자부터 현재 조회 중인 달의 끝까지만 합산
            if (dateStr >= period.start && dateStr <= period.end) {
                const entry = data[dateStr];
                if (entry._deleted) return; // tombstone 항목 건너뜀
                const type = entry.type || '';
                
                if (type === '휴가') {
                    usedDays += 1;
                    details.push(`${dateStr}: 1.0 (${type})`);
                } else if (type === '반차' || type.includes('반차') || type === '휴가(4h)') {
                    // '반차', '반차(4h)', '휴가(4h)'인 경우만 0.5일로 인정
                    usedDays += 0.5;
                    details.push(`${dateStr}: 0.5 (${type})`);
                }
            }
        });
        
        console.group(`${currentYear}년 ${currentMonth + 1}월까지 누적 휴가 사용 내역 (총 ${usedDays}일)`);
        details.forEach(line => console.log(line));
        console.groupEnd();
        
        const budget = data._config.vacationBudget || 0;
        const remaining = budget - usedDays;
        
        // 소수점이 있을 경우 0.5 단위이므로 깔끔하게 표시
        const displayRemaining = Number.isInteger(remaining) ? remaining : remaining.toFixed(1);
        const displayBudget = Number.isInteger(budget) ? budget : budget.toFixed(1);

        vacationTotalEl.innerText = `${displayBudget}일`;
        vacationRemainingEl.innerText = `${displayRemaining}일`; Sky.pips(document.getElementById("pips"), budget, remaining);
    }

    // 칸을 고치는 중이면 다시 그리기를 미룬다(휴대폰에서 고친 값이 실시간으로 들어와도 입력 중인 칸이 사라지지 않게)
    function render() {
        if (editDate || calendarFocused()) {
            pendingRender = true;
            try { calculateStats(); } catch (e) { console.error('통계 계산 오류:', e); }
            return;
        }
        renderNow();
    }
    function renderNow() {
        pendingRender = false;
        calendarBody.innerHTML = '';
        const year = currentDate.getFullYear();
        const month = currentDate.getMonth();

        calendarTitle.innerText = `${year}년 ${month + 1}월`;
        const statMonthText = `${year}년 ${month + 1}월 현황`;
        if (document.getElementById('stat-month')) {
            document.getElementById('stat-month').innerText = statMonthText;
        }

        const two = showTwoMonths();
        document.body.classList.toggle('two-months', two);
        drawMonth(year, month);
        if (two) drawMonth(year, month + 1);   // 위 숫자 칸은 왼쪽 달 기준 그대로

        try {
            calculateStats();
        } catch (e) {
            console.error('통계 계산 오류:', e);
        }
    }

    // 다음 달을 함께 보여 준다(2026-12-24 사용자). 자동: 창 폭 1800px 이상이면 두 달. 직접 고른 값은 이 브라우저에만 기억한다(모니터마다 다르므로 동기화하지 않음)
    const MONTHS_KEY = 'scheduler_months_pref', monthsSwitch = document.getElementById('monthsSwitch');
    const wideForTwo = window.matchMedia('(min-width: 1800px)'), hasSwitch = window.matchMedia('(min-width: 861px)');
    let monthsPref = 'auto';
    try { monthsPref = localStorage.getItem(MONTHS_KEY) || 'auto'; } catch (e) {}
    const showTwoMonths = () => hasSwitch.matches && (monthsPref === '2' || (monthsPref !== '1' && wideForTwo.matches));   // 단추가 없는 좁은 화면은 늘 한 달
    const markMonthsPref = () => monthsSwitch.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.pref === monthsPref)));
    markMonthsPref();
    monthsSwitch.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        monthsPref = b.dataset.pref;
        try { localStorage.setItem(MONTHS_KEY, monthsPref); } catch (err) {}
        markMonthsPref();
        setTimeout(render, 0);   // 적던 칸의 저장(focusout 뒤 0초)이 먼저 끝난 다음에 그린다. 바로 그리면 톡 눌렀을 때 적던 내용이 사라진다
    });
    [wideForTwo, hasSwitch].forEach(m => m.addEventListener('change', () => render()));   // 입력 중이면 render가 끝날 때까지 미룬다

    function drawSky() {   // 하늘 그림에 넘길 하루하루의 값. 계산은 모두 위의 함수를 그대로 쓴다
        const y = currentDate.getFullYear(), m = currentDate.getMonth(), now = new Date(), today = getLocalDateString(now), days = [];
        for (let d = 1, last = new Date(y, m + 1, 0).getDate(); d <= last; d++) {
            const dt = new Date(y, m, d), dow = dt.getDay(), ds = getLocalDateString(dt); if (dow < 1 || dow > 5) continue;
            const e = data[ds] && !data[ds]._deleted ? data[ds] : null, hol = e ? '' : holidayName(ds), type = e ? e.type || '' : hol ? '휴일' : '';
            const def = e || hol ? null : workDefaults(ds), src = e ? { in: e.clockIn, out: e.clockOut } : def;
            const has = src && (e || ds >= today) && timeOk(src.in) && timeOk(src.out) && !isNoTime(type);
            days.push({ ds, d, dow, type, name: hol || holidayName(ds), note: e ? e.note || '' : '', plan: ds > today || !e, today: ds === today,
                in: has ? toMin(src.in) : null, out: has ? toMin(src.out) : null, ack: e ? calculateAcknowledgedTime(ds, e) / 60 : null, now: now.getHours() * 60 + now.getMinutes() });
        }
        Sky.draw(document.getElementById('plot'), `${y}-${m}`, days);
    }

    function drawMonth(y, m) {
        const firstDayDate = new Date(y, m, 1), year = firstDayDate.getFullYear(), month = firstDayDate.getMonth();   // 12월 다음은 이듬해 1월
        const box = document.createElement('div');
        box.className = 'month';
        box.innerHTML = `<h3 class="month-name">${year}년 ${month + 1}월</h3>
            <div class="calendar-grid weekday-row">${['월', '화', '수', '목', '금'].map(w => `<div class="weekday">${w}</div>`).join('')}</div>
            <div class="calendar-grid"></div>`;
        const grid = box.lastElementChild;
        calendarBody.appendChild(box);

        // 1. 해당 월의 모든 날짜 생성 (평일만)
        let firstDayOfWeek = firstDayDate.getDay(); // 0(일) ~ 6(토)
        
        // 월요일 기준 패딩 계산 (월=1, 화=2, ... 금=5, 토=6, 일=0)
        // 5일 캘린더이므로 월요일(1)이 첫 번째 컬럼이 됨
        let paddingDays = 0;
        if (firstDayOfWeek === 0) paddingDays = 0; // 일요일이면 월요일부터 시작하므로 패딩 0
        else if (firstDayOfWeek === 6) paddingDays = 0; // 토요일이면 월요일부터 시작하므로 패딩 0
        else paddingDays = firstDayOfWeek - 1; // 월(1) -> 0, 화(2) -> 1 ... 금(5) -> 4

        // 패딩 셀 추가 (이전 달 평일)
        for (let i = 0; i < paddingDays; i++) {
            const padDiv = document.createElement('div');
            padDiv.className = 'day-cell empty';
            grid.appendChild(padDiv);
        }

        // 실제 날짜 셀 추가
        const lastDay = new Date(year, month + 1, 0).getDate();
        for (let d = 1; d <= lastDay; d++) {
            const date = new Date(year, month, d);
            const dayOfWeek = date.getDay();
            
            // 토(6), 일(0) 제외
            if (dayOfWeek !== 0 && dayOfWeek !== 6) {
                grid.appendChild(createDayCell(date, false));
                // 휴대폰: 고치는 칸은 그 주 아래에 한 줄 전체로 연다(칸 자리에 넓히면 뒤 날짜들의 요일 줄이 밀림)
                if (editDate && isNarrow() && (dayOfWeek === 5 || d === lastDay) && mondayOf(getLocalDateString(date)) === mondayOf(editDate)) {
                    grid.appendChild(makeEditRow(editDate));
                }
            }
        }
    }

    function createDayCell(date, isOtherMonth) {
        const dateStr = getLocalDateString(date);
        const isToday = dateStr === getLocalDateString(new Date());
        const year = date.getFullYear(); // ReferenceError 수정
        
        const dayDiv = document.createElement('div');
        dayDiv.className = `day-cell ${isOtherMonth ? 'other-month' : ''} ${isToday ? 'today' : ''}`;
        
        dayDiv.innerHTML = `<div class="day-num">${date.getDate()}</div>`;

        // 공휴일: 칸은 빨간 바탕. 이름은 따로 줄을 만들지 않고, 기록이 없는 날은 근태 '휴일' + 메모에 공휴일 이름으로 보여 준다
        // (달력 데이터에서 가져오는 값이라 저장하지 않는다. 2026-12-09 사용자)
        const holName = holidayName(dateStr);
        if (holName) dayDiv.classList.add('holiday-text');

        if (isLive()) { fillLiveCell(dayDiv, dateStr); return dayDiv; }

        if (editDate === dateStr) {
            if (!isNarrow()) { fillEditCell(dayDiv, dateStr); return dayDiv; }
            dayDiv.classList.add('edit-src');   // 휴대폰: 입력칸은 이 주 아래 줄에 따로 연다
        }

        if (data[dateStr] && !data[dateStr]._deleted) {
            const entry = data[dateStr];

            const ackTime = calculateAcknowledgedTime(dateStr, entry);
            dayDiv.classList.add('has-entry');

            if (entry.type) {
                dayDiv.innerHTML += `<div class="entry-badge badge-type${entry.type === '휴일' ? ' badge-hol' : ''}">${escapeHtml(entry.type)}</div>`;
            }
            if (entry.clockIn && entry.clockIn !== "INVALID" && !isNoTime(entry.type || '')) {
                dayDiv.innerHTML += `<div class="entry-badge badge-work">${formatTimeForUI(entry.clockIn)}~${formatTimeForUI(entry.clockOut)}</div>`;
            } else if (entry.note || holName) {
                 const shown = entry.note || holName;
                 dayDiv.innerHTML += `<div class="entry-badge badge-note" title="${escapeHtml(shown)}">${escapeHtml(shown)}</div>`;
            }
            const shortWork = isShortWork(entry);
            if (ackTime > 0 || shortWork) {
                const h = Math.floor(ackTime / 3600);
                const m = Math.floor((ackTime % 3600) / 60);
                dayDiv.innerHTML += `<div class="ack-time${shortWork ? ' warn' : ''}"${shortWork ? ' title="근무 시간이 4시간 미만입니다"' : ''}><span class="ack-label">인정 </span><b>${shortWork ? '⚠ ' : ''}${h}h ${m}m</b></div>`;
            }
        } else if (holName) {   // 기록 없는 공휴일(눌러서 여는 좁은 화면)
            dayDiv.innerHTML += `<div class="entry-badge badge-type badge-hol">휴일</div><div class="entry-badge badge-note" title="${escapeHtml(holName)}">${escapeHtml(holName)}</div>`;
        }

        const e0 = data[dateStr] && !data[dateStr]._deleted ? data[dateStr] : null, t0 = e0 ? e0.type || '' : holName ? '휴일' : '';
        if (t0) dayDiv.classList.add(t0 === '휴일' ? 'k-hol' : /휴가|반차/.test(t0) ? 'k-leave' : 'k-type');
        dayDiv.insertAdjacentHTML('afterbegin', Sky.strip({ type: t0, ci: e0 ? formatTimeForUI(e0.clockIn) : '', co: e0 ? formatTimeForUI(e0.clockOut) : '' }, defaultHoursFor(dateStr), isNoTime(t0)));
        dayDiv.onclick = () => startEdit(dateStr);
        return dayDiv;
    }

    // --- 달력 칸에서 바로 입력 (2026-12-09, 사용자: "팝업이 아니라 그냥 직접 입력하는 게 더 편할 것") ---
    // 칸을 누르면 그 칸이 입력칸(근태·시무·종무·메모)으로 바뀐다. 고친 뒤 칸 밖을 누르면 저장,
    // Enter·[저장]은 그대로(기본 시각 포함) 저장, Esc는 취소. 아무것도 안 고치고 나가면 저장하지 않는다.
    let editDate = null, editInit = null, pendingRender = false;
    const isNarrow = () => !!(window.matchMedia && window.matchMedia('(max-width: 560px)').matches);
    const mondayOf = (ds) => { const [y, m, d] = ds.split('-').map(Number), dt = new Date(y, m - 1, d); dt.setDate(dt.getDate() - ((dt.getDay() + 6) % 7)); return getLocalDateString(dt); };
    function makeEditRow(dateStr) {
        const [y, m, d] = dateStr.split('-').map(Number);
        const row = document.createElement('div');
        row.className = 'day-cell ed-row';
        row.innerHTML = `<div class="day-num">${m}/${d} (${WEEKDAY_KO[new Date(y, m - 1, d).getDay()]})</div>`;
        fillEditCell(row, dateStr);
        return row;
    }
    // 근태 목록은 FutureLink 엑셀(근무시간 시트)의 목록과 같게: 반차는 엑셀처럼 '휴가(4h)', '제외'도 있음 (2026-12-09)
    const TYPE_OPTIONS = [['', '정상근무'], ['출장', '출장'], ['휴가', '휴가'], ['휴가(4h)', '휴가(4h) 반차'], ['공가', '공가'], ['병가', '병가'], ['봉사', '봉사(4.5h)'], ['휴일', '휴일'], ['최소근로', '최소근로'], ['제외', '제외']];
    // 최소근로는 한 달에 최대 N번(설정, 기본 2)만 쓸 수 있다. 그 달에 이미 N번 있으면 다른 날에는 고를 수 없다(2026-12-09 사용자)
    function minWorkLimit() {
        const v = Number((data._config || {}).minWorkLimit);
        return (Number.isInteger(v) && v >= 0) ? v : 2;
    }
    function minWorkUsed(dateStr) {   // 그 달의 최소근로 횟수. 지금 보는 날 자신은 뺀다
        const ym = dateStr.slice(0, 7);
        let n = 0;
        Object.keys(data).forEach(k => {
            if (k !== dateStr && k.slice(0, 7) === ym && /^\d{4}-\d{2}-\d{2}$/.test(k) && data[k] && !data[k]._deleted && data[k].type === '최소근로') n++;
        });
        return n;
    }
    function minWorkLocked(dateStr, cur) { return cur !== '최소근로' && minWorkUsed(dateStr) >= minWorkLimit(); }
    function typeOptionsHtml(dateStr, cur) {   // 근태 드롭다운 항목. 한도를 다 쓴 달이면 최소근로를 고를 수 없게 막는다
        const lock = minWorkLocked(dateStr, cur);
        const base = TYPE_OPTIONS.map(([val, t]) => (val === '최소근로' && lock) ? [val, `최소근로 (월 ${minWorkLimit()}회 모두 씀)`, true] : [val, t, false]);
        const opts = base.some(([val]) => val === cur) ? base : [...base, [cur, cur, false]];
        return opts.map(([val, t, dis]) => `<option value="${escapeHtml(val)}" ${val === cur ? 'selected' : ''} ${dis ? 'disabled' : ''}>${escapeHtml(t)}</option>`).join('');
    }
    const minWorkMsg = () => `최소근로는 한 달에 최대 ${minWorkLimit()}번까지 쓸 수 있습니다.`;
    function customHolidayList() {
        const raw = data._config && data._config.customHolidaysJson;
        if (raw === undefined) return CH_DEFAULT;
        try { const v = JSON.parse(raw); return Array.isArray(v) ? v : CH_DEFAULT; } catch (e) { return CH_DEFAULT; }
    }
    // 규칙 하나가 그 해에 해당하는 날짜(Date). n이 5면 '마지막'
    function chDate(h, year) {
        const m = Number(h.m);
        if (!(m >= 1 && m <= 12)) return null;
        if (h.kind === 'nth') {
            const w = Number(h.w), n = Number(h.n);
            if (!(w >= 0 && w <= 6) || !(n >= 1 && n <= 5)) return null;
            if (n === 5) { const d = new Date(year, m, 0); while (d.getDay() !== w) d.setDate(d.getDate() - 1); return d; }
            const first = new Date(year, m - 1, 1);
            const day = 1 + ((w - first.getDay() + 7) % 7) + (n - 1) * 7;
            const d = new Date(year, m - 1, day);
            return d.getMonth() === m - 1 ? d : null;
        }
        const d = Number(h.d);
        if (!(d >= 1 && d <= 31)) return null;
        return new Date(year, m - 1, Math.min(d, new Date(year, m, 0).getDate()));
    }
    const chCache = {};
    function customHolidaysOf(year) {   // {'2026-11-23': '연구원 창립기념일', ...}
        const key = year + '|' + ((data._config && data._config.customHolidaysJson) || 'default');
        if (chCache[key]) return chCache[key];
        const map = {};
        customHolidayList().forEach(h => {
            const d = chDate(h, year);
            if (d) map[getLocalDateString(d)] = h.name || '쉬는 날';
        });
        return (chCache[key] = map);
    }
    function holidayName(dateStr) {
        const y = Number(dateStr.slice(0, 4));
        return (holidays[y] && holidays[y][dateStr]) || customHolidaysOf(y)[dateStr] || '';
    }
    function editValues(dateStr) {
        const entry = (data[dateStr] && !data[dateStr]._deleted) ? data[dateStr] : {};
        const hol = (data[dateStr] && !data[dateStr]._deleted) ? '' : holidayName(dateStr);
        if (hol) return { type: '휴일', ci: '', co: '', note: hol, has: false, auto: true };   // 기록 없는 공휴일은 휴일+이름으로(저장 안 한 값)
        const autoNote = (data[dateStr] && !data[dateStr]._deleted && !entry.note) ? holidayName(dateStr) : '';   // 기록은 있는데 메모가 빈 공휴일: 이름만 메모에 보여 줌
        let ci = formatTimeForUI(entry.clockIn), co = formatTimeForUI(entry.clockOut);
        // 기록이 없고 공휴일이 아닌 평일이면 근무시간 기본값(요일·전날·다음 날 근태 규칙)을 미리 넣어 둔다(근태 종류가 있는 날은 넣지 않음)
        const wd = workDefaults(dateStr);
        if (!entry.clockIn && !entry.clockOut && !entry.type && wd) { ci = wd.in; co = wd.out; }
        return { type: entry.type || '', ci, co, note: entry.note || autoNote, has: !!(data[dateStr] && !data[dateStr]._deleted), auto: !!autoNote };
    }
    function editAckRow(ds) {   // 눌러서 여는 화면: 저장된 시각으로 센 날만 인정 시간 보정 줄
        const entry = (data[ds] && !data[ds]._deleted) ? data[ds] : null;
        if (!entry || !(workSpanMinutes(entry) > 0)) return '';
        return `<div class="ed-ack"><span class="muted">인정</span>${ackBtn(-1)}<b class="ed-ack-val">${ackText(calculateAcknowledgedTime(ds, entry))}</b>${ackBtn(1)}<span class="ack-delta-slot">${ackDelta(ackAdjustOf(entry))}</span></div>`;
    }
    function fillEditCell(dayDiv, dateStr) {
        const v = editValues(dateStr); editInit = v;
        dayDiv.classList.add('editing');
        const box = document.createElement('div');
        box.className = 'ed-box';
        box.innerHTML = `
            <select class="ed-type" aria-label="근태 종류">${typeOptionsHtml(dateStr, v.type)}</select>
            <div class="ed-times"><input class="ed-in" value="${escapeHtml(v.ci)}" placeholder="시무" inputmode="numeric" maxlength="5" aria-label="시무"><span>~</span><input class="ed-out" value="${escapeHtml(v.co)}" placeholder="종무" inputmode="numeric" maxlength="5" aria-label="종무"></div>
            ${editAckRow(dateStr)}
            <input class="ed-note" value="${escapeHtml(v.note)}" placeholder="메모" maxlength="100" aria-label="메모">
            <div class="ed-actions"><button type="button" class="ed-ok">저장</button>${v.has ? '<button type="button" class="ed-del">지우기</button>' : ''}<button type="button" class="ed-cancel" aria-label="취소">✕</button></div>
            <div class="ed-msg"></div>`;
        dayDiv.appendChild(box);
        // 칸 안의 빈 곳·단추를 눌러도 입력칸에서 포커스가 빠지지 않게(빠지면 "밖을 누름"으로 보고 저장함)
        dayDiv.addEventListener('mousedown', (e) => { if (!e.target.closest('input, select')) e.preventDefault(); });
        dayDiv.addEventListener('focusout', () => {
            setTimeout(() => { if (editDate === dateStr && !dayDiv.contains(document.activeElement)) finishEdit(false); }, 0);
        });
        dayDiv.addEventListener('keydown', (e) => {
            if (e.isComposing) return;
            if (e.key === 'Enter') { e.preventDefault(); finishEdit(true); }
            else if (e.key === 'Escape') { e.preventDefault(); stopEdit(); }
        });
        box.querySelector('.ed-ok').onclick = (e) => { e.stopPropagation(); finishEdit(true); };
        box.querySelector('.ed-cancel').onclick = (e) => { e.stopPropagation(); stopEdit(); };
        const del = box.querySelector('.ed-del');
        if (del) del.onclick = (e) => {
            e.stopPropagation();
            if (!del.dataset.armed) { del.dataset.armed = '1'; del.textContent = '한 번 더 누르면 지움'; return; }
            const ds = editDate; editDate = null;
            const beforeType = typeOfDay(ds);
            data[ds] = { _deleted: true, updatedAt: Date.now() };   // 지운 표시(다른 기기에도 지워지게)
            commitDay(ds, beforeType);
        };
    }
    // --- 넓은 화면: 모든 칸에 입력칸이 늘 보임 (2026-12-09, 사용자: "눌러야 보이는데 그냥 직접 입력이 가능하도록") ---
    // 고친 뒤 그 칸 밖으로 나가면 저장, Enter는 바로 저장(비어 있는 평일은 회색으로 보이는 기본 시각으로),
    // Esc는 되돌리기. 모두 비우면 지운 것으로 본다. 좁은 화면(760px 이하)은 칸이 좁아 예전처럼 눌러서 연다.
    const isLive = () => !(window.matchMedia && window.matchMedia('(max-width: 760px)').matches);
    const calendarFocused = () => { const a = document.activeElement; return !!(a && a.matches && a.matches('input, select') && calendarBody.contains(a)); };
    function defaultHoursFor(dateStr) { return workDefaults(dateStr); }

    // --- 근무시간 기본값 계산 ---
    function workCfg() {   // 저장된 설정 위에 처음 값을 깔아서 빠진 칸을 채운다
        const saved = (data._config && data._config.work) || {};
        const week = {}, rules = {};
        Object.keys(WORK_DEFAULT.week).forEach(k => { week[k] = { ...WORK_DEFAULT.week[k], ...((saved.week || {})[k] || {}) }; });
        WORK_TYPES.forEach(t => { rules[t] = { ...WORK_DEFAULT.rules[t], ...((saved.rules || {})[t] || {}) }; });
        return { week, rules };
    }
    function parseHM(s) {   // '09:00' → 분. 잘못되었거나 비었거나 '-'면 null
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(s == null ? '' : s).trim());
        if (!m) return null;
        const h = +m[1], mi = +m[2];
        return (h < 24 && mi < 60) ? h * 60 + mi : null;
    }
    function parseOut(s, inMin) {   // '+4:00'(시무로부터) 또는 '16:00'
        s = String(s == null ? '' : s).trim();
        if (s.charAt(0) === '+') {
            const m = /^\+(\d{1,2}):(\d{2})$/.exec(s);
            return m ? inMin + (+m[1]) * 60 + (+m[2]) : null;
        }
        return parseHM(s);
    }
    function typeOfDay(ds, ov) {   // 그날의 근태. 기록이 없는 공휴일은 '휴일'로 본다(엑셀에서는 휴일로 적는 날). ov: {날짜: 근태}로 일부 날짜를 가정해 볼 수 있다
        if (ov && Object.prototype.hasOwnProperty.call(ov, ds)) return ov[ds];
        const e = data[ds];
        if (e && !e._deleted) return e.type || '';
        return holidayName(ds) ? '휴일' : '';
    }
    function addDays(ds, n) { const dt = liveDate(ds); dt.setDate(dt.getDate() + n); return getLocalDateString(dt); }
    function workDefaults(ds, ov) {   // {in:'09:00', out:'22:00'} 또는 null(주말·공휴일·설정이 잘못된 경우)
        const dow = liveDate(ds).getDay();
        if (dow < 1 || dow > 5 || holidayName(ds)) return null;
        const cfg = workCfg(), w = cfg.week[WORK_WEEK_KEYS[dow]];
        let inMin = parseHM(w.in);
        if (inMin == null) return null;
        if (dow >= 2) {   // 화~금: 전날 근태에 따른 출근 시각(월요일은 월요일 값 그대로)
            const r = cfg.rules[typeOfDay(addDays(ds, -1), ov)];
            const n = r ? parseHM(r.nextIn) : null;
            if (n != null) inMin = n;
        }
        let outSpec = w.out;
        if (dow <= 4) {   // 월~목: 다음 날 근태에 따른 퇴근 시각(금요일은 금요일 값 그대로)
            const r = cfg.rules[typeOfDay(addDays(ds, 1), ov)];
            if (r && parseOut(r.prevOut, inMin) != null) outSpec = r.prevOut;
        }
        const outMin = parseOut(outSpec, inMin);
        if (outMin == null || outMin >= 24 * 60) return null;
        const f = (min) => `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`;
        return { in: f(inMin), out: f(outMin) };
    }

    // --- 근태를 바꾸면 옆 날짜의 시각을 규칙대로 맞춘다 (2026-12-09 사용자 선택) ---
    // 다음 날 시무(예: 출장 다음 날 11:00)와 전날 종무(예: 쉬는 날 전날 시무+4:00)가 바뀐다.
    // 안전장치: 오늘 이후 날짜만, 기록이 있는 정상근무일만, 저장된 시각이 "바뀌기 전 기본값과 똑같을 때"만(직접 고친 시각은 그대로).
    function adjustNeighbors(ds, oldType) {
        const newType = typeOfDay(ds);
        if (oldType === newType) return [];
        const today = getLocalDateString(new Date());
        const dow = liveDate(ds).getDay();
        const targets = [];
        if (dow >= 1 && dow <= 4) targets.push(addDays(ds, 1));    // 다음 날(화~금): 시무가 바뀜
        if (dow >= 2 && dow <= 5) targets.push(addDays(ds, -1));   // 전날(월~목): 종무가 바뀜
        const moved = [];
        targets.forEach(n => {
            if (n < today) return;
            const rec = data[n];
            if (!rec || rec._deleted || rec.type) return;
            const oldDef = workDefaults(n, { [ds]: oldType }), newDef = workDefaults(n);
            if (!oldDef || !newDef) return;
            // 시무·종무를 따로 본다: 저장된 값이 바뀌기 전 기본값과 같은 쪽만 바꾸고, 직접 고친 쪽은 그대로 둔다
            const ci = formatTimeForUI(rec.clockIn), co = formatTimeForUI(rec.clockOut);
            const setIn = ci === oldDef.in && newDef.in !== oldDef.in, setOut = co === oldDef.out && newDef.out !== oldDef.out;
            if (!setIn && !setOut) return;
            const prev = JSON.stringify(rec);
            delete rec.ackSeconds;   // 시각이 바뀌므로 인정 시간은 다시 계산
            delete rec.ackAdjust;
            if (setIn) rec.clockIn = newDef.in + ':00';
            if (setOut) rec.clockOut = newDef.out + ':00';
            rec.updatedAt = Date.now();
            moved.push({ ds: n, prev, oldIn: ci, oldOut: co, in: setIn ? newDef.in : ci, out: setOut ? newDef.out : co });
        });
        return moved;
    }
    // 이미 저장된 오늘 이후의 정상근무일 중, 시각이 "이웃 날 규칙이 없을 때의 기본값" 그대로인 쪽을 규칙대로 바꾼다(설정의 [저장된 날 맞추기]).
    // 예: 출장 다음 날이 이미 09:00~19:00으로 저장돼 있으면 시무 09:00만 11:00으로(종무 19:00은 직접 고친 값이라 그대로).
    function resyncPlan() {
        const today = getLocalDateString(new Date());
        const plan = [];
        Object.keys(data).sort().forEach(ds => {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(ds) || ds < today) return;
            const rec = data[ds];
            if (!rec || rec._deleted || rec.type) return;
            const base = workDefaults(ds, { [addDays(ds, -1)]: '', [addDays(ds, 1)]: '' }), cur = workDefaults(ds);
            if (!base || !cur) return;
            const ci = formatTimeForUI(rec.clockIn), co = formatTimeForUI(rec.clockOut);
            const setIn = ci === base.in && cur.in !== base.in, setOut = co === base.out && cur.out !== base.out;
            if (setIn || setOut) plan.push({ ds, oldIn: ci, oldOut: co, in: setIn ? cur.in : ci, out: setOut ? cur.out : co });
        });
        return plan;
    }
    function pushDayToServer(ds) {
        if (isSyncEnabled && window.firebase && currentUser) {
            try { firebase.database().ref('users/' + currentUser.uid).child(ds).set(data[ds]).catch(err => console.error('동기화 실패:', err)); }
            catch (err) { console.error('Firebase 접근 오류:', err); }
        }
    }
    let toastTimer = null;
    function showToast(text, actionLabel, onAction) {
        let el = document.getElementById('app-toast');
        if (!el) { el = document.createElement('div'); el.id = 'app-toast'; el.className = 'toast'; document.body.appendChild(el); }
        el.innerHTML = `<span></span>${actionLabel ? '<button type="button">' + escapeHtml(actionLabel) + '</button>' : ''}`;
        el.firstChild.textContent = text;
        const hide = () => { el.classList.remove('show'); };
        const b = el.querySelector('button');
        if (b) b.onclick = () => { try { onAction(); } finally { hide(); } };
        el.classList.add('show');
        clearTimeout(toastTimer); toastTimer = setTimeout(hide, 9000);
    }
    function commitDay(ds, beforeType) {   // data[ds]에 새 값을 넣은 뒤 부른다: 옆 날짜를 맞추고 저장하고 알려 준다
        const moved = adjustNeighbors(ds, beforeType);
        saveData(ds);
        if (!moved.length) return;
        moved.forEach(m => pushDayToServer(m.ds));
        const md = (s) => `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}`;
        const parts = moved.map(m => `${md(m.ds)} ` + [m.oldIn !== m.in ? `시무 ${m.oldIn}→${m.in}` : '', m.oldOut !== m.out ? `종무 ${m.oldOut}→${m.out}` : ''].filter(Boolean).join(' '));
        showToast('옆 날짜를 규칙대로 맞췄습니다: ' + parts.join(', '), '되돌리기', () => {
            moved.forEach(m => { data[m.ds] = JSON.parse(m.prev); });
            localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
            moved.forEach(m => pushDayToServer(m.ds));
            render();
        });
    }
    // --- 남은 날에 나누기 (2026-12-24 사용자): 지난 날은 적힌 시각대로 두고, 목표에서 모자라거나 남는 시간을 남은 날의 종무로 맞춘다 ---
    // 그대로 두는 날: 근무형태가 있는 날·공휴일(항상), 메모가 있는 날(그날 사정이 있다는 뜻), 다음 날 근태 때문에 일찍 끝내는 날(늘릴 때만). 뒤의 둘은 창에서 체크하면 넣을 수 있다.
    // 시무는 바꾸지 않는다. 하루 인정 4시간 아래로 줄이거나 22:00을 넘기지 않는다. 미리 보여 주고 [적용]을 눌러야 저장한다.
    const BAL_MIN = 240, BAL_UNIT = 30;
    let monthSums = { base: 0, total: 0 }, balPick = {};
    // 월말에 맞출 차이(분). -120이면 2시간 부족까지 괜찮다는 뜻, 0이면 목표에 딱 맞춤. 이 브라우저에 기억한다 (2026-12-24 사용자)
    const BAL_GOAL_KEY = 'scheduler_balance_goal';
    let balGoal = (() => { try { const v = Math.round(Number(localStorage.getItem(BAL_GOAL_KEY))); return isFinite(v) && Math.abs(v) <= 5999 ? v : 0; } catch (e) { return 0; } })();
    const goalText = (g) => g === 0 ? '딱 맞게' : `${hm(Math.abs(g))} ${g < 0 ? '부족' : '남게'}`;
    const ackOfSpan = (e) => e > 0 ? 240 * Math.floor(e / 270) + Math.min(e % 270, 240) : 0;
    const spanForAck = (a) => { const q = Math.floor((a - 1) / 240); return 270 * q + (a - 240 * q); };   // 인정 a분이 되는 가장 짧은 시무~종무
    const hm = (min) => `${Math.floor(min / 60)}:${pad2(min % 60)}`, clock = (min) => `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`;
    function balancePlan(pick) {
        const year = currentDate.getFullYear(), month = currentDate.getMonth(), now = new Date(), today = getLocalDateString(now), nowMin = now.getHours() * 60 + now.getMinutes();
        const rules = workCfg().rules, days = [];
        let total = Math.round(monthSums.total / 60), missing = 0;
        for (let d = 1, last = new Date(year, month + 1, 0).getDate(); d <= last; d++) {
            const date = new Date(year, month, d), dow = date.getDay(), ds = getLocalDateString(date);
            if (dow < 1 || dow > 5) continue;
            const rec = data[ds] && !data[ds]._deleted ? data[ds] : null, type = (rec && rec.type) || '', hol = holidayName(ds);
            if (ds < today) { if (!rec && !hol) missing++; continue; }
            const def = rec ? null : workDefaults(ds), src = rec ? { in: rec.clockIn, out: rec.clockOut } : def;
            const o = { ds, dow, note: ((rec && rec.note) || '').trim(), isNew: !rec && !!def, ack: rec ? Math.round(calculateAcknowledgedTime(ds, rec) / 60) : 0 };
            const usable = src && timeOk(src.in) && timeOk(src.out);
            if (usable) { o.in = toMin(src.in); o.out = toMin(src.out); }
            if (o.isNew) { o.ack = ackOfSpan(o.out - o.in); total += o.ack; }   // 기록 없는 평일은 회색으로 보이는 기본 시각대로 일한다고 본다
            if (type || hol) o.fixed = type || hol;
            else if (!usable) o.fixed = '시각 없음';
            else if (ds === today && nowMin >= o.out) o.fixed = '오늘 근무 끝';
            else {
                const nt = dow <= 4 ? typeOfDay(addDays(ds, 1)) : '';
                if (nt && rules[nt] && parseOut(rules[nt].prevOut, o.in) != null) o.before = nt;
                o.max = Math.max(o.ack, ackOfSpan(WORK_TO - Math.max(o.in, WORK_FROM)));
                o.min = Math.min(o.ack, Math.max(BAL_MIN, ds === today ? ackOfSpan(nowMin - o.in) : 0));
            }
            o.next = o.ack;
            days.push(o);
        }
        const base = monthSums.base * 60, diff = total - base, gap = diff - balGoal, up = gap < 0;   // gap: 맞출 값에서 모자라거나(-) 남는(+) 시간
        const open = days.filter(o => !o.fixed);
        open.forEach(o => {
            o.room = up ? o.max - o.ack : o.ack - o.min;
            o.why = o.note ? `메모: ${o.note}` : up && o.before ? `다음 날 ${o.before}` : '';
            o.on = o.room > 0 && (pick && o.ds in pick ? pick[o.ds] : !o.why);
        });
        let left = Math.abs(gap);
        const run = (list) => {   // 30분씩: 늘릴 때는 짧은 날부터, 줄일 때는 긴 날부터 → 하루에 몰리지 않는다
            for (;;) {
                const step = up ? Math.min(BAL_UNIT, Math.ceil(left / 10) * 10) : Math.min(BAL_UNIT, Math.floor(left / 10) * 10);
                if (step <= 0) return;
                const c = list.filter(o => up ? o.next < o.max : o.next > o.min).sort((a, b) => up ? a.next - b.next || (a.ds < b.ds ? -1 : 1) : b.next - a.next || (a.ds < b.ds ? 1 : -1))[0];
                if (!c) return;
                const v = up ? Math.min(step, c.max - c.next) : Math.min(step, c.next - c.min);
                c.next += up ? v : -v; left = Math.max(0, left - v);
            }
        };
        const on = open.filter(o => o.on);
        if (up) { run(on.filter(o => o.dow <= 4 && !o.why)); run(on); } else run(on);   // 모자라면 월~목을 먼저, 그래도 모자라면 일찍 끝내는 금요일
        open.forEach(o => { o.newOut = o.next === o.ack ? o.out : Math.max(o.in, WORK_FROM) + spanForAck(o.next); });
        const future = days.reduce((a, o) => a + o.ack, 0);
        return { days, open, diff, gap, up, base, total, missing, done: total - future, future, need: base - (total - future),
            after: total + open.reduce((a, o) => a + o.next - o.ack, 0) - base, changes: open.filter(o => o.newOut !== o.out || o.isNew),
            spare: open.filter(o => !o.on && o.room > 0).reduce((a, o) => a + o.room, 0) };
    }
    const balBar = document.getElementById('balance-bar'), balModal = document.getElementById('balance-modal');
    function renderBalanceBar() {
        const now = new Date(), past = currentDate.getFullYear() * 12 + currentDate.getMonth() < now.getFullYear() * 12 + now.getMonth();
        const p = past ? null : balancePlan();
        const over = past || !p.days.length, v = over ? Math.round(monthSums.total / 60) - monthSums.base * 60 : p.diff;
        const can = !over && (p.up || p.open.some(o => o.room > 0));
        // 큰 글씨는 목표와의 차이, 아랫줄은 그 까닭(2026-12-30 사용자: "남습니다", "앞으로 채울 시간"이 헷갈린다)
        const goal = hm(monthSums.base * 60), ahead = currentDate.getFullYear() * 12 + currentDate.getMonth() > now.getFullYear() * 12 + now.getMonth();
        const big = v === 0 ? (over ? '목표에 <br>딱 맞았습니다' : '목표에 <br>딱 맞습니다') : `${Sky.dur(Math.abs(v))} <br>${v < 0 ? (over ? '모자랐습니다' : '모자랍니다') : (over ? '더 일했습니다' : '더 일합니다')}`;
        const why = over ? `목표 <b>${goal}</b> · 일한 시간 <b>${hm(Math.round(monthSums.total / 60))}</b>`
            : `${p.need > 0 ? `목표 <b>${goal}</b>까지 <b>${hm(p.need)}</b> 남음` : `목표 <b>${goal}</b>을 이미 채움`} · ${ahead ? '이 달에' : '오늘부터'} 잡힌 근무 <b>${hm(p.future)}</b>`;
        balBar.innerHTML = `<p class="say-k">${over ? '이 달은' : '예정대로면'}${v ? ' 목표보다' : ''}</p><p class="say-v">${big}</p><p class="say-n">${why}</p>` +
            (over ? '' : `<button class="sky-btn" type="button" id="btn-balance"${can ? '' : ' disabled title="종무를 고칠 수 있는 날이 없습니다"'}>남은 날에 나누기</button>`);
    }
    balBar.addEventListener('click', (e) => { if (e.target.closest('#btn-balance:not(:disabled)')) { balPick = {}; document.getElementById('balance-list').innerHTML = ''; fillGoal(); renderBalance(); balModal.style.display = 'flex'; } });
    function renderBalance() {
        const p = balancePlan(balPick), WD = '일월화수목금토', md = (s) => `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}`;
        const chg = p.changes.filter(o => o.newOut !== o.out).length;
        const say = (v) => v === 0 ? '목표에 딱 맞습니다' : `<b>${hm(Math.abs(v))}</b> ${v < 0 ? '모자랍니다' : '더 일합니다'}`;
        const head = `예정대로면 ${say(p.diff)}. ` + (balGoal && p.gap ? `정한 값까지 <b>${hm(Math.abs(p.gap))}</b> ${p.up ? '더 일하면 됩니다' : '줄여도 됩니다'}. ` : '') +
            (chg ? `아래처럼 ${chg}일을 바꾸면 ${say(p.after)}.` : p.gap === 0 ? (balGoal ? '정한 값과 같습니다.' : '') : p.up ? '종무를 늦출 수 있는 날이 없습니다.' : Math.abs(p.gap) < 10 ? '차이가 10분보다 적어 그대로 둡니다.' : '종무를 당길 수 있는 날이 없습니다.');
        const warn = [];
        const short = p.after < balGoal;
        if (short && p.spare) warn.push(`그대로 둔 날을 체크하면 최대 ${hm(p.spare)}까지 더 채울 수 있습니다.`);
        else if (short) warn.push('남은 날을 모두 22:00까지 채워도 모자랍니다. 근무형태를 바꿔야 채울 수 있습니다.');
        if (p.missing) warn.push(`지난 평일 중 기록이 없는 날이 ${p.missing}일 있습니다. 0시간으로 셌습니다.`);
        document.getElementById('balance-head').innerHTML = `<p>${head}</p>${warn.map(w => `<p class="bal-warn">${w}</p>`).join('')}`;
        const rowHtml = (o) => {
            const day = `<span class="d">${md(o.ds)} ${WD[o.dow]}</span>`;
            if (o.fixed) return `<div class="bal-row off"><span></span>${day}<span class="w">${escapeHtml(o.fixed)}${o.note ? ` · ${escapeHtml(o.note)}` : ''}</span><span class="h">${hm(o.ack)}</span></div>`;
            const moved = o.newOut !== o.out, why = [o.why, !o.room ? (p.up ? '더 늦출 수 없음' : '더 줄일 수 없음') : '', o.isNew ? '기록 없음, 기본 시각으로 저장' : ''].filter(Boolean).join(' · ');
            return `<label class="bal-row${moved ? ' chg' : ''}${o.room ? '' : ' off'}"><input type="checkbox" data-ds="${o.ds}"${o.on ? ' checked' : ''}${o.room ? '' : ' disabled'}>${day}<span class="w">${clock(o.in)}~${moved ? `<s>${clock(o.out)}</s> <b>${clock(o.newOut)}</b>` : clock(o.out)}${why ? `<small>${escapeHtml(why)}</small>` : ''}</span><span class="h">${moved ? `<s>${hm(o.ack)}</s> <b>${hm(o.next)}</b>` : hm(o.ack)}</span></label>`;
        };
        const keep = p.days.filter(o => o.fixed || !o.room), list = document.getElementById('balance-list'), wasOpen = !!list.querySelector('details[open]');
        list.innerHTML = p.days.filter(o => !keep.includes(o)).map(rowHtml).join('') + (keep.length ? `<details${wasOpen ? ' open' : ''}><summary>바꾸지 않는 날 ${keep.length}일</summary>${keep.map(rowHtml).join('')}</details>` : '');
        const ok = document.getElementById('balance-apply');
        ok.disabled = !p.changes.length; ok.textContent = p.changes.length ? `${p.changes.length}일 적용` : '바꿀 날 없음';
        ok.onclick = () => applyBalance(p.changes);
    }
    document.getElementById('balance-list').addEventListener('change', (e) => { const ds = e.target.dataset.ds; if (!ds) return; balPick[ds] = e.target.checked; renderBalance(); const b = balModal.querySelector(`[data-ds="${ds}"]`); if (b) b.focus(); });
    function saveDays(list) { localStorage.setItem(STORAGE_KEY, JSON.stringify(data)); list.forEach(pushDayToServer); render(); }
    function applyBalance(changes) {
        const prev = changes.map(o => [o.ds, data[o.ds] ? JSON.stringify(data[o.ds]) : null]), at = Date.now();
        changes.forEach(o => {
            const rec = data[o.ds] && !data[o.ds]._deleted ? data[o.ds] : { type: '', note: '', clockIn: clock(o.in) + ':00' };
            rec.clockOut = clock(o.newOut) + ':00'; rec.updatedAt = at;
            delete rec.ackSeconds; delete rec.ackAdjust;   // 시각이 바뀌므로 인정 시간은 다시 계산
            data[o.ds] = rec;
        });
        balModal.style.display = 'none';
        const ids = changes.map(o => o.ds);
        saveDays(ids);
        showToast(`${ids.length}일의 종무를 바꿨습니다.`, '되돌리기', () => {   // 되돌린 값이 다른 기기에서도 최신이 되게 시각을 새로 찍는다
            const t = Date.now();
            prev.forEach(([ds, s]) => { data[ds] = s ? { ...JSON.parse(s), updatedAt: t } : { _deleted: true, updatedAt: t }; });
            saveDays(ids);
        });
    }
    const goalH = document.getElementById('balance-goal-h'), goalM = document.getElementById('balance-goal-m'), goalSign = document.getElementById('balance-goal-sign');
    function fillGoal() { goalH.value = Math.floor(Math.abs(balGoal) / 60); goalM.value = Math.abs(balGoal) % 60; goalSign.value = balGoal < 0 ? 'less' : 'more'; }   // 처음 값은 '남게'(사용자)
    function readGoal() {
        const n = (el, max) => Math.max(0, Math.min(max, parseInt(el.value, 10) || 0)), v = n(goalH, 99) * 60 + n(goalM, 59);
        balGoal = v === 0 ? 0 : goalSign.value === 'more' ? v : -v;
        try { localStorage.setItem(BAL_GOAL_KEY, String(balGoal)); } catch (e) {}
        balPick = {};   // 늘릴지 줄일지가 바뀔 수 있어 체크는 처음 상태로
        renderBalance(); renderBalanceBar();
    }
    [goalH, goalM, goalSign].forEach(el => { el.addEventListener('input', readGoal); if (el !== goalSign) el.addEventListener('blur', () => { goalH.value = Math.floor(Math.abs(balGoal) / 60); goalM.value = Math.abs(balGoal) % 60; }); });
    document.getElementById('balance-close').onclick = () => balModal.style.display = 'none';
    balModal.addEventListener('click', (e) => { if (e.target === balModal) balModal.style.display = 'none'; });

    // 이 근태는 시무·종무를 빈칸으로 보이고 인정 시간만 보인다(2026-12-09 사용자 요청).
    // 저장된 시각은 지우지 않는다(엑셀에서 보내온 시각이라 지우면 엑셀과 다시 주고받게 됨).
    const NO_TIME_TYPES = ['최소근로', '휴가(4h)', '반차', '휴가', '공가', '휴일', '병가', '봉사', '봉사(4.5h)'];
    const isNoTime = (t) => NO_TIME_TYPES.includes(t);
    function setNoTime(cell, on) {
        cell.classList.toggle('notime', on);
        cell.querySelectorAll('.ed-in, .ed-out').forEach(i => { i.disabled = on; });
    }
    function dropAckAdjustIfChanged(rec, t, ci, co) {   // 근태·시무·종무 중 하나라도 바뀌면 인정 시간 보정은 의미가 없어 지운다
        if (rec.ackAdjust === undefined) return;
        if ((rec.type || '') !== (t || '') || (rec.clockIn || '') !== (ci || '') || (rec.clockOut || '') !== (co || '')) delete rec.ackAdjust;
    }
    const ackBtn = (step) => `<button type="button" class="ack-btn" data-adj="${step}" tabindex="-1" aria-label="인정 시간 1분 ${step > 0 ? '늘리기' : '줄이기'}" title="회사 기록과 다르면 1분 단위로 보정">${step > 0 ? '+' : '−'}</button>`;
    const ackDelta = (adj) => adj ? `<small class="ack-delta" title="회사 기록에 맞춘 보정 ${adj > 0 ? '+' : '−'}${Math.abs(adj)}분">${adj > 0 ? '+' : '−'}${Math.abs(adj)}</small>` : '';
    const ackText = (sec) => `${Math.floor(sec / 3600)}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}`;   // 4h 0m이 아니라 4:00 꼴(사용자 요청)
    /** 넓은 화면 인정 칸 안쪽: 시각으로 센 날은 양쪽에 −/+ 단추(마우스를 올리면 보임)와 보정값 */
    function ackInnerHtml(entry, ack) {
        const short = !!entry && isShortWork(entry);
        if (!(ack > 0 || short)) return '';
        const adjustable = !!entry && workSpanMinutes(entry) > 0;
        return (adjustable ? ackBtn(-1) : '') + `<b>${short ? '⚠ ' : ''}${ackText(ack)}</b>` + (adjustable ? ackDelta(ackAdjustOf(entry)) + ackBtn(1) : '');
    }
    function refreshAckBox(ds) {   // 보정 단추를 누른 뒤 그 날의 인정 칸만 바로 새로 쓴다(전체 다시 그리기가 미뤄져도 보이도록)
        const entry = (data[ds] && !data[ds]._deleted) ? data[ds] : null;
        const ack = entry ? calculateAcknowledgedTime(ds, entry) : 0;
        const live = calendarBody.querySelector(`.day-cell.live[data-date="${ds}"] .ack-time`);
        if (live) live.innerHTML = ackInnerHtml(entry, ack);
        const ed = calendarBody.querySelector('.day-cell.editing .ed-ack-val');
        if (ed && editDate === ds) { ed.textContent = ackText(ack); const d = calendarBody.querySelector('.day-cell.editing .ack-delta-slot'); if (d) d.innerHTML = ackDelta(ackAdjustOf(entry)); }
    }
    function adjustAck(ds, step) {
        const rec = data[ds];
        if (!rec || rec._deleted || !(workSpanMinutes(rec) > 0)) return;
        const cur = ackAdjustOf(rec), next = Math.max(-ACK_ADJUST_MAX, Math.min(ACK_ADJUST_MAX, cur + step));
        if (next === cur) { showToast(`보정은 ±${ACK_ADJUST_MAX}분까지입니다.`); return; }
        if (next === 0) delete rec.ackAdjust; else rec.ackAdjust = next;
        rec.updatedAt = Date.now();
        saveData(ds);   // 저장·동기화, 통계도 갱신
        refreshAckBox(ds);
    }
    calendarBody.addEventListener('mousedown', (e) => { if (e.target.closest('.ack-btn')) e.preventDefault(); });   // 단추를 눌러도 입력칸 포커스가 빠지지 않게(빠지면 저장으로 봄)
    calendarBody.addEventListener('click', (e) => {
        const b = e.target.closest('.ack-btn'); if (!b) return;
        e.preventDefault(); e.stopPropagation();
        const cell = b.closest('.day-cell');
        const ds = cell && (cell.dataset.date || (cell.classList.contains('editing') ? editDate : null));
        if (ds) adjustAck(ds, Number(b.dataset.adj));
    });
    function fillLiveCell(dayDiv, dateStr) {
        const entry = (data[dateStr] && !data[dateStr]._deleted) ? data[dateStr] : null;
        const hol = entry ? '' : holidayName(dateStr);   // 기록 없는 공휴일: 휴일 + 메모에 공휴일 이름(저장하지 않은 표시값)
        const v = hol ? { type: '휴일', ci: '', co: '', note: hol, auto: true }
            : { type: (entry && entry.type) || '', ci: entry ? formatTimeForUI(entry.clockIn) : '', co: entry ? formatTimeForUI(entry.clockOut) : '', note: (entry && entry.note) || '' };
        // 공휴일에 기록이 있어도(예: 엑셀에서 온 휴일) 메모가 비어 있으면 공휴일 이름을 메모에 보여 준다(저장하지 않은 표시값)
        if (entry && !v.note && holidayName(dateStr)) { v.note = holidayName(dateStr); v.auto = true; }
        const def = defaultHoursFor(dateStr);
        dayDiv.classList.add('live');
        if (entry) dayDiv.classList.add('has-entry');
        dayDiv.dataset.date = dateStr;
        dayDiv._init = v;
        // 순서: 근태 → 시무~종무 → 인정 시간 → 메모(맨 아래). 인정 시간이 없는 칸도 한 줄을 비워 둬 메모 줄이 칸마다 맞는다(2026-12-09 사용자)
        const ackEntry = entry || (hol ? { type: '휴일' } : null);
        const ack = ackEntry ? calculateAcknowledgedTime(dateStr, ackEntry) : 0;
        const short = !!ackEntry && isShortWork(ackEntry);   // 시무~종무가 4시간 미만이면 경고(2026-12-11 사용자)
        const ackHtml = ackInnerHtml(ackEntry, ack);   // 4h 0m이 아니라 4:00 꼴(사용자 요청)   // 넓은 화면은 '인정' 글자 없이 시간만(사용자 요청)
        const box = document.createElement('div');
        box.className = 'ed-box';
        box.innerHTML = `
            <select class="ed-type${v.type ? ' filled' : ''}${v.type === '휴일' ? ' t-hol' : ''}" aria-label="${dateStr} 근태 종류">${typeOptionsHtml(dateStr, v.type)}</select>
            <div class="ed-times"><input class="ed-in${v.ci ? ' filled' : ''}" value="${escapeHtml(v.ci)}" placeholder="${def ? def.in : '시무'}" inputmode="numeric" maxlength="5" aria-label="${dateStr} 시무"><span>~</span><input class="ed-out${v.co ? ' filled' : ''}" value="${escapeHtml(v.co)}" placeholder="${def ? def.out : '종무'}" inputmode="numeric" maxlength="5" aria-label="${dateStr} 종무"></div>
            <div class="ack-time${short ? ' warn' : ''}"${short ? ' title="근무 시간이 4시간 미만입니다"' : ''}>${ackHtml}</div>
            <input class="ed-note${v.note ? ' filled' : ''}" value="${escapeHtml(v.note)}" placeholder="" maxlength="100" aria-label="${dateStr} 메모" title="${escapeHtml(v.note)}">
            <div class="ed-msg"></div>`;
        dayDiv.appendChild(box);
        setNoTime(dayDiv, isNoTime(v.type));
        if (v.type) dayDiv.classList.add(v.type === '휴일' ? 'k-hol' : /휴가|반차/.test(v.type) ? 'k-leave' : 'k-type');
        dayDiv.insertAdjacentHTML('afterbegin', Sky.strip(v, def, isNoTime(v.type)));
    }
    function liveDate(ds) { const [y, m, d] = ds.split('-').map(Number); return new Date(y, m - 1, d); }
    function commitLive(cell, force) {
        if (!cell.isConnected || cell._done) return;
        const ds = cell.dataset.date, init = cell._init;
        const t = cell.querySelector('.ed-type').value, note = cell.querySelector('.ed-note').value.trim();
        let ciRaw = cell.querySelector('.ed-in').value.trim(), coRaw = cell.querySelector('.ed-out').value.trim();
        const dirty = t !== init.type || ciRaw !== init.ci || coRaw !== init.co || note !== init.note.trim();
        if (!dirty && (!force || init.auto)) return;   // 안 고친 공휴일은 Enter로도 저장하지 않는다
        if (t === '최소근로' && init.type !== '최소근로' && minWorkUsed(ds) >= minWorkLimit()) {   // 한 달 한도(드롭다운에서 막혀 있지만 다른 기기에서 늘었을 때를 대비)
            cell.querySelector('.ed-msg').textContent = minWorkMsg();
            return;
        }
        if (isNoTime(t)) {   // 시각 칸은 빈칸으로 보이기만 하고, 저장된 시각은 그대로 둔다
            const cur = (data[ds] && !data[ds]._deleted) ? data[ds] : {};
            ciRaw = formatTimeForUI(cur.clockIn); coRaw = formatTimeForUI(cur.clockOut);
        }
        // 시각을 한쪽만 적었으면 다른 쪽은 회색으로 보이던 기본 시각으로, Enter로 빈 평일을 저장하면 둘 다 기본 시각으로
        const def = t ? null : defaultHoursFor(ds);
        if (def) {
            if (ciRaw && !coRaw) coRaw = def.out;
            else if (coRaw && !ciRaw) ciRaw = def.in;
            else if (force && !ciRaw && !coRaw && !note) { ciRaw = def.in; coRaw = def.out; }
        }
        let ci = normalizeTime(ciRaw), co = normalizeTime(coRaw);
        const msg = cell.querySelector('.ed-msg');
        if ((ciRaw && ci === 'INVALID') || (coRaw && co === 'INVALID')) {
            msg.textContent = '시각은 0900 또는 09:00처럼';
            ((ciRaw && ci === 'INVALID') ? cell.querySelector('.ed-in') : cell.querySelector('.ed-out')).classList.add('bad');
            return;
        }
        if (!isNoTime(t)) { const cl = clampWorkTimes(ci, co); ci = cl.ci; co = cl.co; if (cl.notes.length) showToast(clampMsg(cl.notes)); }
        cell._done = true;
        const beforeType = typeOfDay(ds);
        if (!t && !ci && !co && !note) {   // 모두 비우면 지운 것으로
            if (data[ds] && !data[ds]._deleted) data[ds] = { _deleted: true, updatedAt: Date.now() };
            else { refreshLive(cell); return; }
        } else {
            if (!data[ds] || data[ds]._deleted) data[ds] = {};
            delete data[ds].ackSeconds;   // 여기서 직접 고치면 보내온 인정 시간을 버리고 다시 계산한다
            dropAckAdjustIfChanged(data[ds], t, ci, co);
            Object.assign(data[ds], { type: t, clockIn: ci, clockOut: co, note, updatedAt: Date.now() });
        }
        commitDay(ds, beforeType);   // 근태가 바뀌었으면 옆 날짜 시각도 맞춘다. 다른 칸에 입력 중이면 전체 다시 그리기는 미뤄진다
        refreshLive(cell);
    }
    // 저장한 칸만 새로 그린다. 그 칸 안에 커서가 있으면(Enter) 커서를 빼고 전체를 다시 그린다.
    function refreshLive(cell) {
        if (!cell.isConnected) return;
        if (cell.contains(document.activeElement)) { document.activeElement.blur(); }
        if (!calendarFocused()) { renderNow(); return; }
        cell.replaceWith(createDayCell(liveDate(cell.dataset.date), false));
    }
    calendarBody.addEventListener('focusout', (e) => {
        const cell = e.target.closest('.day-cell.live');
        if (!cell) return;
        setTimeout(() => {
            if (!cell.contains(document.activeElement)) commitLive(cell, false);
            if (pendingRender && !editDate && !calendarFocused()) renderNow();
        }, 0);
    });
    calendarBody.addEventListener('keydown', (e) => {
        const cell = e.target.closest('.day-cell.live');
        if (!cell || e.isComposing) return;
        if (e.key === 'Enter') { e.preventDefault(); commitLive(cell, true); }
        else if (e.key === 'Escape') {   // 되돌리기
            e.preventDefault();
            cell._done = true;
            refreshLive(cell);
        }
    });
    calendarBody.addEventListener('input', (e) => {
        const cell = e.target.closest('.day-cell.live');
        if (!cell) return;
        e.target.classList.remove('bad');
        e.target.classList.toggle('filled', !!e.target.value);
        if (e.target.matches('.ed-type')) { setNoTime(cell, isNoTime(e.target.value)); e.target.classList.toggle('t-hol', e.target.value === '휴일'); }
        cell.querySelector('.ed-msg').textContent = '';
    });
    if (window.matchMedia) window.matchMedia('(max-width: 760px)').addEventListener('change', () => { editDate = null; editInit = null; renderNow(); });

    function startEdit(dateStr) {
        if (editDate === dateStr) return;
        if (editDate) finishEdit(false);
        if (editDate) return;   // 앞 칸 시각이 잘못돼 저장 못 했으면 그 칸에 머문다
        editDate = dateStr;
        renderNow();
        const inp = calendarBody.querySelector('.day-cell.editing .ed-in');
        if (inp) { inp.focus(); inp.select(); }
    }
    function stopEdit() { editDate = null; editInit = null; renderNow(); }
    function finishEdit(force) {
        const cell = calendarBody.querySelector('.day-cell.editing');
        if (!editDate || !cell) { editDate = null; return; }
        const t = cell.querySelector('.ed-type').value, ciRaw = cell.querySelector('.ed-in').value.trim(), coRaw = cell.querySelector('.ed-out').value.trim(), note = cell.querySelector('.ed-note').value.trim();
        const dirty = t !== editInit.type || ciRaw !== editInit.ci || coRaw !== editInit.co || note !== editInit.note.trim();
        if (!dirty && (!force || editInit.auto)) { stopEdit(); return; }   // 안 고친 공휴일은 Enter로도 저장하지 않는다
        if (t === '최소근로' && editInit.type !== '최소근로' && minWorkUsed(editDate) >= minWorkLimit()) {
            cell.querySelector('.ed-msg').textContent = minWorkMsg();
            return;
        }
        let ci = normalizeTime(ciRaw), co = normalizeTime(coRaw);
        if ((ciRaw && ci === 'INVALID') || (coRaw && co === 'INVALID')) {
            cell.querySelector('.ed-msg').textContent = '시각은 0900 또는 09:00처럼 적어 주세요.';
            const bad = (ciRaw && ci === 'INVALID') ? cell.querySelector('.ed-in') : cell.querySelector('.ed-out');
            bad.classList.add('bad'); bad.focus(); bad.select();
            return;
        }
        if (!isNoTime(t)) { const cl = clampWorkTimes(ci, co); ci = cl.ci; co = cl.co; if (cl.notes.length) showToast(clampMsg(cl.notes)); }
        const ds = editDate; editDate = null; editInit = null;
        const beforeType = typeOfDay(ds);
        if (!t && !ci && !co && !note) {   // 모두 비우면 지운 것으로
            if (data[ds] && !data[ds]._deleted) { data[ds] = { _deleted: true, updatedAt: Date.now() }; commitDay(ds, beforeType); }
            else renderNow();
            return;
        }
        if (!data[ds] || data[ds]._deleted) data[ds] = {};   // 지운 뒤 다시 넣기
        delete data[ds].ackSeconds;   // 여기서 직접 고치면 보내온 인정 시간을 버리고 다시 계산한다
        dropAckAdjustIfChanged(data[ds], t, ci, co);
        Object.assign(data[ds], { type: t, clockIn: ci, clockOut: co, note, updatedAt: Date.now() });
        commitDay(ds, beforeType);
    }

    // --- Action Handlers ---

    // Sync Handlers
    // 리셋 일자 고르기(월·일) 목록
    const selResetMonth = document.getElementById('select-reset-month');
    const selResetDay = document.getElementById('select-reset-day');
    const vacMsg = document.getElementById('vacation-setting-msg');
    selResetMonth.innerHTML = Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}">${i + 1}월</option>`).join('');
    selResetDay.innerHTML = Array.from({ length: 31 }, (_, i) => `<option value="${i + 1}">${i + 1}일</option>`).join('');
    const showVacMsg = (text) => { vacMsg.textContent = text; vacMsg.className = 'form-msg error'; vacMsg.style.display = text ? 'block' : 'none'; };

    // --- 근무시간 기본값 설정 창 ---
    const workBox = document.getElementById('work-defaults-box');
    const workMsg = document.getElementById('work-setting-msg');
    const showWorkMsg = (text, ok) => { workMsg.textContent = text; workMsg.className = 'form-msg ' + (ok ? 'success' : 'error'); workMsg.style.display = text ? 'block' : 'none'; };
    const WD_ROWS = [['mon', '월'], ['tue', '화'], ['wed', '수'], ['thu', '목'], ['fri', '금']];
    workBox.innerHTML = `
        <div class="wd-grid">
            <span class="wd-head"></span><span class="wd-head">시무</span><span class="wd-head">종무</span>
            ${WD_ROWS.map(([k, label]) => `<span class="wd-label">${label}요일</span>
                <input class="form-input form-input-sm" data-wk="${k}" data-f="in" placeholder="09:00" maxlength="5" aria-label="${label}요일 시무">
                <input class="form-input form-input-sm" data-wk="${k}" data-f="out" placeholder="22:00 또는 +4:00" maxlength="6" aria-label="${label}요일 종무">`).join('')}
        </div>
        <div class="wd-sub">근무형태에 따라 바뀌는 시각</div>
        <div class="wd-grid">
            <span class="wd-head">근무형태</span><span class="wd-head">다음 날 출근</span><span class="wd-head">전날 퇴근</span>
            ${WORK_TYPES.map(t => `<span class="wd-label">${escapeHtml(t)}</span>
                <input class="form-input form-input-sm" data-rule="${escapeHtml(t)}" data-f="nextIn" placeholder="없음" maxlength="5" aria-label="${escapeHtml(t)} 다음 날 출근">
                <input class="form-input form-input-sm" data-rule="${escapeHtml(t)}" data-f="prevOut" placeholder="없음" maxlength="6" aria-label="${escapeHtml(t)} 전날 퇴근">`).join('')}
        </div>`;
    const inputMinWork = document.getElementById('input-minwork-limit');
    const shownWork = (v) => (v === '-' || v == null) ? '' : v;
    function fillWorkForm() {
        const cfg = workCfg();
        workBox.querySelectorAll('input[data-wk]').forEach(i => { i.value = shownWork(cfg.week[i.dataset.wk][i.dataset.f]); i.classList.remove('bad'); });
        workBox.querySelectorAll('input[data-rule]').forEach(i => { i.value = shownWork(cfg.rules[i.dataset.rule][i.dataset.f]); i.classList.remove('bad'); });
        inputMinWork.value = String(minWorkLimit());
        inputMinWork.classList.remove('bad');
        showWorkMsg('');
        fillBulkRange();
    }
    // 입력 글자를 저장 형식으로: '9:00'·'0900'→'09:00', '+4'→'+4:00', 비어 있으면 optional일 때 '-'. 잘못되면 null
    function normWork(raw, rel, optional) {
        const s = String(raw || '').trim();
        if (!s) return optional ? '-' : null;
        if (s.charAt(0) === '+') {
            if (!rel) return null;
            const m = /^\+\s*(\d{1,2})(?::(\d{2}))?$/.exec(s);
            if (!m) return null;
            const mi = m[2] ? +m[2] : 0;
            return mi < 60 ? `+${+m[1]}:${pad2(mi)}` : null;
        }
        const t = normalizeTime(s);
        return (!t || t === 'INVALID') ? null : t.slice(0, 5);
    }
    // 설정을 이 기기에 저장하고 로그인되어 있으면 서버에도 올린다(연차 설정과 같은 방식)
    function persistConfig() {
        data._config.updatedAt = Date.now();
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        if (isSyncEnabled && window.firebase && currentUser) {
            try {
                firebase.database().ref('users/' + currentUser.uid).set(data)
                    .then(() => console.log('설정 클라우드 동기화 완료'))
                    .catch(err => console.error('설정 동기화 실패:', err));
            } catch (err) { console.error('Firebase 접근 오류:', err); }
        }
    }
    document.getElementById('btn-work-save').onclick = (e) => {
        if (e) e.preventDefault();
        const week = {}, rules = {};
        let bad = null;
        workBox.querySelectorAll('input').forEach(i => i.classList.remove('bad'));
        const flag = (i, label) => { if (!bad) bad = `${label}: 시각은 0900 또는 09:00처럼${i.dataset.f === 'in' || i.dataset.f === 'nextIn' ? '' : ', 종무는 +4:00처럼'} 적어 주세요.`; i.classList.add('bad'); };
        workBox.querySelectorAll('input[data-wk]').forEach(i => {
            const k = i.dataset.wk, f = i.dataset.f;
            const v = normWork(i.value, f === 'out', false);
            if (v == null) flag(i, WD_ROWS.find(r => r[0] === k)[1] + '요일 ' + (f === 'in' ? '시무' : '종무'));
            (week[k] = week[k] || {})[f] = v;
        });
        workBox.querySelectorAll('input[data-rule]').forEach(i => {
            const t = i.dataset.rule, f = i.dataset.f;
            const v = normWork(i.value, f === 'prevOut', true);
            if (v == null) flag(i, t + (f === 'nextIn' ? ' 다음 날 출근' : ' 전날 퇴근'));
            (rules[t] = rules[t] || {})[f] = v;
        });
        inputMinWork.classList.remove('bad');
        const limRaw = inputMinWork.value.trim(), lim = Number(limRaw);
        if (!limRaw || !Number.isInteger(lim) || lim < 0 || lim > 31) {
            inputMinWork.classList.add('bad');
            if (!bad) bad = '최소근로 횟수는 0~31 사이의 정수로 적어 주세요.';
        }
        if (bad) { showWorkMsg(bad, false); return; }
        data._config.work = { week, rules };
        data._config.minWorkLimit = lim;
        persistConfig();
        fillWorkForm();
        render();
        showWorkMsg('저장했습니다. 기록이 없는 평일의 회색 시각에 바로 적용됩니다.', true);
    };
    document.getElementById('btn-work-reset').onclick = (e) => {
        if (e) e.preventDefault();
        delete data._config.work;
        delete data._config.minWorkLimit;
        persistConfig();
        fillWorkForm();
        render();
        showWorkMsg('처음 값(엑셀 기본 수식과 같은 값)으로 되돌렸습니다.', true);
    };

    // --- 쉬는 날 설정 창 (근로자의 날, 연구원 창립기념일 같은 공휴일 달력에 없는 날) ---
    const chBox = document.getElementById('custom-holidays-box');
    const chMsg = document.getElementById('custom-holidays-msg');
    const showChMsg = (text, ok) => { chMsg.textContent = text; chMsg.className = 'form-msg ' + (ok ? 'success' : 'error'); chMsg.style.display = text ? 'block' : 'none'; };
    const CH_NTH = [[1, '첫째'], [2, '둘째'], [3, '셋째'], [4, '넷째'], [5, '마지막']];
    const CH_WD = [[1, '월요일'], [2, '화요일'], [3, '수요일'], [4, '목요일'], [5, '금요일']];
    let chRows = [];
    const optList = (list, sel, suffix) => list.map(([v, t]) => `<option value="${v}" ${Number(v) === Number(sel) ? 'selected' : ''}>${t}${suffix || ''}</option>`).join('');
    function chRowHtml(h) {
        const months = Array.from({ length: 12 }, (_, i) => [i + 1, `${i + 1}월`]);
        const days = Array.from({ length: 31 }, (_, i) => [i + 1, `${i + 1}일`]);
        const isNth = h.kind === 'nth';
        return `<div class="ch-row">
            <input class="form-input form-input-sm ch-name" value="${escapeHtml(h.name || '')}" placeholder="이름 (예: 연구원 창립기념일)" maxlength="30" aria-label="쉬는 날 이름">
            <div class="ch-line">
                <select class="form-input form-input-sm ch-kind" aria-label="규칙 종류"><option value="date" ${isNth ? '' : 'selected'}>매년 같은 날짜</option><option value="nth" ${isNth ? 'selected' : ''}>매년 ○째 주 ○요일</option></select>
                <select class="form-input form-input-sm ch-m" aria-label="월">${optList(months, h.m)}</select>
                ${isNth
                    ? `<select class="form-input form-input-sm ch-n" aria-label="몇째 주">${optList(CH_NTH, h.n)}</select><select class="form-input form-input-sm ch-w" aria-label="요일">${optList(CH_WD, h.w)}</select>`
                    : `<select class="form-input form-input-sm ch-d" aria-label="일">${optList(days, h.d)}</select>`}
                <button type="button" class="ch-del" aria-label="이 쉬는 날 지우기" title="지우기">✕</button>
            </div>
            <div class="ch-next"></div>
        </div>`;
    }
    function chReadRows() {   // 화면의 입력칸을 읽어 목록으로
        return [...chBox.querySelectorAll('.ch-row')].map(row => {
            const kind = row.querySelector('.ch-kind').value;
            const base = { name: row.querySelector('.ch-name').value.trim(), kind, m: Number(row.querySelector('.ch-m').value) };
            return kind === 'nth'
                ? { ...base, n: Number(row.querySelector('.ch-n') ? row.querySelector('.ch-n').value : 4), w: Number(row.querySelector('.ch-w') ? row.querySelector('.ch-w').value : 1) }
                : { ...base, d: Number(row.querySelector('.ch-d') ? row.querySelector('.ch-d').value : 1) };
        });
    }
    function chUpdateNext() {   // 규칙이 어느 날짜가 되는지 올해부터 3년치를 보여 줘서 맞게 넣었는지 확인하게 한다
        const y0 = new Date().getFullYear();
        chBox.querySelectorAll('.ch-row').forEach((row, i) => {
            const h = chReadRows()[i];
            const dates = [0, 1, 2].map(k => chDate(h, y0 + k)).filter(Boolean).map(d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}(${WEEKDAY_KO[d.getDay()]})`);
            row.querySelector('.ch-next').textContent = dates.length ? '해당 날짜: ' + dates.join(', ') : '';
        });
    }
    function chRender() { chBox.innerHTML = chRows.map(chRowHtml).join('') || '<p class="help-text" style="margin:0">쉬는 날이 없습니다. 아래 [+ 쉬는 날 추가]로 넣으세요.</p>'; chUpdateNext(); }
    function chFill() { chRows = JSON.parse(JSON.stringify(customHolidayList())); chRender(); showChMsg(''); }
    chBox.addEventListener('change', (e) => {
        if (e.target.matches('.ch-kind')) {   // 규칙 종류가 바뀌면 그 줄의 입력칸 모양이 바뀐다
            const rows = chReadRows(); const i = [...chBox.querySelectorAll('.ch-row')].indexOf(e.target.closest('.ch-row'));
            const h = rows[i];
            rows[i] = h.kind === 'nth' ? { name: h.name, kind: 'nth', m: h.m, n: 4, w: 1 } : { name: h.name, kind: 'date', m: h.m, d: 1 };
            chRows = rows; chRender(); return;
        }
        chUpdateNext();
    });
    chBox.addEventListener('input', () => { chUpdateNext(); showChMsg(''); });
    chBox.addEventListener('click', (e) => {
        const del = e.target.closest('.ch-del');
        if (!del) return;
        const rows = chReadRows(); rows.splice([...chBox.querySelectorAll('.ch-row')].indexOf(del.closest('.ch-row')), 1);
        chRows = rows; chRender();
    });
    document.getElementById('btn-ch-add').onclick = (e) => { if (e) e.preventDefault(); chRows = chReadRows(); chRows.push({ name: '', kind: 'date', m: 1, d: 1 }); chRender(); showChMsg(''); };
    document.getElementById('btn-ch-save').onclick = (e) => {
        if (e) e.preventDefault();
        const rows = chReadRows();
        const bad = rows.findIndex(h => !h.name);
        if (bad >= 0) { chBox.querySelectorAll('.ch-name')[bad].classList.add('bad'); showChMsg('이름을 적어 주세요.', false); return; }
        data._config.customHolidaysJson = JSON.stringify(rows);
        persistConfig();
        chRows = rows; chRender();
        render();
        showChMsg('저장했습니다. 달력에 바로 반영됩니다.', true);
    };
    document.getElementById('btn-ch-reset').onclick = (e) => {
        if (e) e.preventDefault();
        delete data._config.customHolidaysJson;
        persistConfig();
        chFill();
        render();
        showChMsg('처음 값(근로자의 날, 연구원 창립기념일)으로 되돌렸습니다.', true);
    };

    // --- 기본값 일괄 저장: 기록이 비어 있는 평일에 위 기본값을 시무·종무로 저장 (2026-12-09 사용자: 6월 이후를 설정값으로 한꺼번에) ---
    const bulkFrom = document.getElementById('bulk-from');
    const bulkTo = document.getElementById('bulk-to');
    const bulkMsg = document.getElementById('bulk-msg');
    const btnBulk = document.getElementById('btn-bulk-apply');
    let bulkArmed = null;   // 미리 센 결과. 같은 단추를 한 번 더 눌러야 저장한다
    const showBulkMsg = (text, ok) => { bulkMsg.textContent = text; bulkMsg.className = 'form-msg ' + (ok ? 'success' : 'error'); bulkMsg.style.display = text ? 'block' : 'none'; };
    const resetBulk = () => { bulkArmed = null; btnBulk.textContent = '일괄 저장'; };
    function fillBulkRange() {   // 시작 달: 기록이 있는 마지막 달의 다음 달, 끝 달: 그 해 12월
        let last = '';
        Object.keys(data).forEach(k => { if (/^\d{4}-\d{2}-\d{2}$/.test(k) && data[k] && !data[k]._deleted && (data[k].clockIn || data[k].type) && k > last) last = k; });
        const base = last ? new Date(+last.slice(0, 4), +last.slice(5, 7), 1) : new Date(currentDate.getFullYear(), currentDate.getMonth(), 1);
        bulkFrom.value = `${base.getFullYear()}-${pad2(base.getMonth() + 1)}`;
        bulkTo.value = `${base.getFullYear()}-12`;
        resetBulk(); showBulkMsg('');
    }
    function bulkTargets() {
        const f = bulkFrom.value, t = bulkTo.value;
        if (!/^\d{4}-\d{2}$/.test(f) || !/^\d{4}-\d{2}$/.test(t)) return { error: '시작 달과 끝 달을 골라 주세요.' };
        if (f > t) return { error: '끝 달이 시작 달보다 앞입니다.' };
        const [fy, fm] = f.split('-').map(Number), [ty, tm] = t.split('-').map(Number);
        if ((ty - fy) * 12 + (tm - fm) >= 24) return { error: '한 번에 24개월까지만 저장할 수 있습니다.' };
        const days = []; let hasRec = 0, hols = 0;
        const end = new Date(ty, tm, 0);
        for (const d = new Date(fy, fm - 1, 1); d <= end; d.setDate(d.getDate() + 1)) {
            const dow = d.getDay();
            if (dow < 1 || dow > 5) continue;
            const ds = getLocalDateString(d);
            if (data[ds] && !data[ds]._deleted) { hasRec++; continue; }
            if (holidayName(ds)) { hols++; continue; }
            const wd = workDefaults(ds);
            if (wd) days.push([ds, wd]);
        }
        return { days, hasRec, hols };
    }
    [bulkFrom, bulkTo].forEach(e => e.addEventListener('input', () => { resetBulk(); showBulkMsg(''); }));
    btnBulk.onclick = (e) => {
        if (e) e.preventDefault();
        if (!bulkArmed) {
            const r = bulkTargets();
            if (r.error) { showBulkMsg(r.error, false); return; }
            if (!r.days.length) { showBulkMsg(`저장할 날이 없습니다(기록이 있는 ${r.hasRec}일, 공휴일 ${r.hols}일은 건너뜀).`, false); return; }
            bulkArmed = r;
            btnBulk.textContent = `${r.days.length}일 저장 확인`;
            showBulkMsg(`${r.days.length}일에 기본값을 저장합니다(기록이 있는 ${r.hasRec}일, 공휴일 ${r.hols}일은 건너뜀). 맞으면 단추를 한 번 더 누르세요.`, true);
            return;
        }
        const now = Date.now(), upd = {};
        bulkArmed.days.forEach(([ds, wd]) => {
            const rec = { clockIn: wd.in + ':00', clockOut: wd.out + ':00', type: '', note: '', updatedAt: now };
            data[ds] = rec; upd[ds] = rec;
        });
        const n = bulkArmed.days.length;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        if (isSyncEnabled && window.firebase && currentUser) {
            try {
                firebase.database().ref('users/' + currentUser.uid).update(upd)
                    .then(() => console.log('일괄 저장 클라우드 동기화 완료'))
                    .catch(err => console.error('일괄 저장 동기화 실패:', err));
            } catch (err) { console.error('Firebase 접근 오류:', err); }
        }
        resetBulk();
        render();
        showBulkMsg(`${n}일에 기본값을 저장했습니다.`, true);
    };

    // --- 저장된 날 규칙대로 맞추기 ---
    const resyncMsg = document.getElementById('resync-msg');
    const btnResync = document.getElementById('btn-resync');
    let resyncArmed = null;
    const showResyncMsg = (text, ok) => { resyncMsg.textContent = text; resyncMsg.className = 'form-msg ' + (ok ? 'success' : 'error'); resyncMsg.style.display = text ? 'block' : 'none'; };
    const resetResync = () => { resyncArmed = null; btnResync.textContent = '저장된 날 맞추기'; };
    const mdLabel = (s) => `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}`;
    const planLabel = (p) => `${mdLabel(p.ds)} ` + [p.oldIn !== p.in ? `시무 ${p.oldIn}→${p.in}` : '', p.oldOut !== p.out ? `종무 ${p.oldOut}→${p.out}` : ''].filter(Boolean).join(' ');
    btnResync.onclick = (e) => {
        if (e) e.preventDefault();
        if (!resyncArmed) {
            const plan = resyncPlan();
            if (!plan.length) { showResyncMsg('바꿀 날이 없습니다. 오늘 이후 저장된 날은 모두 규칙에 맞거나 직접 고친 시각입니다.', true); return; }
            resyncArmed = plan;
            btnResync.textContent = `${plan.length}일 맞추기 확인`;
            showResyncMsg(`${plan.length}일을 바꿉니다: ` + plan.slice(0, 8).map(planLabel).join(', ') + (plan.length > 8 ? ` 외 ${plan.length - 8}일` : '') + '. 맞으면 단추를 한 번 더 누르세요.', true);
            return;
        }
        const now = Date.now(), upd = {};
        resyncArmed.forEach(p => {
            const rec = data[p.ds];
            delete rec.ackSeconds;   // 시각이 바뀌므로 인정 시간은 다시 계산
            delete rec.ackAdjust;
            rec.clockIn = p.in + ':00'; rec.clockOut = p.out + ':00'; rec.updatedAt = now;
            upd[p.ds] = rec;
        });
        const n = resyncArmed.length;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        if (isSyncEnabled && window.firebase && currentUser) {
            try { firebase.database().ref('users/' + currentUser.uid).update(upd).catch(err => console.error('맞추기 동기화 실패:', err)); }
            catch (err) { console.error('Firebase 접근 오류:', err); }
        }
        resetResync();
        render();
        showResyncMsg(`${n}일을 규칙대로 맞췄습니다.`, true);
    };

    syncSettingsBtn.onclick = () => {
        updateAuthUI(currentUser);
        resetResync(); showResyncMsg('');
        inputVacationBudget.value = data._config.vacationBudget || '';
        const r = resetMD();
        selResetMonth.value = String(r.m);
        selResetDay.value = String(r.d);
        showVacMsg('');
        fillWorkForm();
        chFill();
        syncModal.style.display = 'flex';
    };

    btnVacationSave.onclick = (e) => {
        if (e) e.preventDefault();

        const val = inputVacationBudget.value ? inputVacationBudget.value.trim() : "";
        if (!val) {
            showVacMsg("총 연차 일수를 입력해 주세요.");
            return;
        }

        const budget = Number(val);
        if (isNaN(budget) || budget < 0) {
            showVacMsg("연차 일수는 0 이상의 숫자로 적어 주세요.");
            return;
        }

        // 1. 내부 데이터 업데이트 (총 연차 + 리셋 일자)
        data._config.vacationBudget = budget;
        data._config.vacationResetMonth = Number(selResetMonth.value);
        data._config.vacationResetDay = Number(selResetDay.value);
        data._config.updatedAt = Date.now();
        
        // 2. 우선적으로 화면 갱신 및 모달 닫기 (사용자 반응성)
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        calculateStats();
        syncModal.style.display = 'none';
        
        // 3. 백그라운드에서 클라우드 동기화 시도
        if (isSyncEnabled && window.firebase && currentUser) {
            try {
                const dbRef = firebase.database().ref('users/' + currentUser.uid);
                dbRef.set(data)
                    .then(() => console.log('연차 정보 클라우드 동기화 완료'))
                    .catch(err => console.error('연차 정보 동기화 실패:', err));
            } catch (err) {
                console.error('Firebase 접근 오류:', err);
            }
        }
    };

    syncModalClose.onclick = () => { syncModal.style.display = 'none'; };

    // Vacation Detail Modal Handlers
    btnVacationDetail.onclick = () => {
        const currentYear = currentDate.getFullYear();
        const currentMonth = currentDate.getMonth(); // 0-based
        const period = vacationPeriod(currentYear, currentMonth);
        vacationModalTitle.innerText = `${currentYear}년 ${currentMonth + 1}월까지 사용 내역 (${period.start}부터)`;

        let html = '';
        let usedCount = 0;
        let details = [];

        // 현재 로직과 동일하게 필터링하여 리스트 생성
        Object.keys(data).sort().forEach(dateStr => {
            if (dateStr.startsWith('_')) return;
            const [y, m, d] = dateStr.split('-').map(Number);
            if (dateStr >= period.start && dateStr <= period.end) {
                const entry = data[dateStr];
                const type = entry.type || '';
                if (type === '휴가') {
                    details.push(`<div class="vac-row"><span class="vac-date">${dateStr}</span><span class="vac-type">${escapeHtml(type)}</span><span class="vac-days vac-full">1.0일</span></div>`);
                    usedCount += 1;
                } else if (type === '반차' || type.includes('반차') || type === '휴가(4h)') {
                    details.push(`<div class="vac-row"><span class="vac-date">${dateStr}</span><span class="vac-type">${escapeHtml(type)}</span><span class="vac-days vac-half">0.5일</span></div>`);
                    usedCount += 0.5;
                }
            }
        });

        if (details.length === 0) {
            html = '<div class="vac-empty">기록된 휴가 내역이 없습니다.</div>';
        } else {
            html = details.join('') + `<div class="vac-row vac-total"><span>합계</span><span class="vac-days">${usedCount}일</span></div>`;
        }
        
        vacationList.innerHTML = html;
        vacationModal.style.display = 'flex';
    };

    vacationModalClose.onclick = () => {
        vacationModal.style.display = 'none';
    };

    authLoginBtn.onclick = async () => {
        const email = authEmailInput.value.trim();
        const password = authPasswordInput.value;
        if (!email || !password) {
            alert("이메일과 비밀번호를 모두 입력해주세요.");
            return;
        }
        initFirebase();
        authLoginBtn.disabled = true;
        authLoginBtn.textContent = "로그인 중...";
        try {
            await firebase.auth().signInWithEmailAndPassword(email, password);
            authPasswordInput.value = '';
            alert("로그인 성공! 이제 본인 계정으로 안전하게 실시간 동기화됩니다.");
            if (syncModal) syncModal.style.display = 'none';
        } catch (err) {
            console.error('로그인 실패:', err);
            let msg = "로그인에 실패했습니다. 이메일과 비밀번호를 확인해주세요.";
            if (err.code === 'auth/invalid-email') msg = "올바른 이메일 형식이 아닙니다.";
            else if (err.code === 'auth/operation-not-allowed') msg = "Firebase 콘솔에서 '이메일/비밀번호' 로그인이 활성화되지 않았습니다.";
            else if (err.code === 'auth/too-many-requests') msg = "로그인 시도가 너무 많습니다. 잠시 후 다시 시도해주세요.";
            alert(msg + `\n(${err.code || err.message})`);
        } finally {
            authLoginBtn.disabled = false;
            authLoginBtn.textContent = "로그인";
        }
    };

    authLogoutBtn.onclick = async () => {
        if (!confirm("로그아웃하시겠습니까? (현재 기기에 저장된 데이터는 유지됩니다)")) return;
        try {
            await firebase.auth().signOut();
            alert("로그아웃되었습니다.");
        } catch (err) {
            console.error('로그아웃 오류:', err);
        }
    };

    // targetDateStr이 인자로 오면 해당 날짜만 부분 업데이트, 없으면 전체 데이터 업로드
    function saveData(targetDateStr = null) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        
        if (isSyncEnabled && window.firebase && currentUser) {
            const dbRef = firebase.database().ref('users/' + currentUser.uid);
            
            if (targetDateStr && data[targetDateStr] !== undefined) {
                console.log(`${targetDateStr} 데이터 동기화 중...`);
                // .set()으로 노드 전체 교체 (tombstone 잔재 제거)
                dbRef.child(targetDateStr).set(data[targetDateStr])
                    .catch(err => console.error('동기화 실패:', err));
            } else if (targetDateStr === false) {
                // 단순 로컬 저장용 (삭제 등 이미 처리된 경우)
                console.log('로컬 저장 완료');
            } else {
                console.log('전체 데이터를 클라우드로 푸시합니다...');
                dbRef.set(data)
                    .then(() => console.log('전체 동기화 완료'))
                    .catch(err => console.error('전체 동기화 실패:', err));
            }
        }
        render();
    }

    // 달을 옮길 때는 1일로 맞춘다(31일에 옮기면 30일까지인 달을 건너뛰었다). 그리기는 0초 뒤로 미뤄 적던 칸이 먼저 저장되게 한다(2026-12-24)
    const moveMonth = (n) => { currentDate = new Date(currentDate.getFullYear(), currentDate.getMonth() + n, 1); setTimeout(render, 0); };
    prevMonthBtn.onclick = () => moveMonth(-1);
    nextMonthBtn.onclick = () => moveMonth(1);
    // 오늘이 있는 달로 이동(2026-12-09 사용자)
    document.getElementById('today-btn').onclick = () => {
        currentDate = new Date();
        setTimeout(() => {
            render();
            const t = calendarBody.querySelector('.day-cell.today');
            if (t && t.scrollIntoView) t.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }, 0);
    };

    // --- File-based Backup & GitHub Sync ---

    // 1. 데이터 내보내기 (JSON 다운로드)
    btnExport.onclick = () => {
        const dataStr = JSON.stringify(data, null, 2);
        const blob = new Blob([dataStr], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'data.json';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        alert("데이터가 data.json 파일로 다운로드되었습니다.\n이 파일을 폴더에 넣고 GitHub에 올리면 모바일에서 불러올 수 있습니다.");
    };

    // 2. 데이터 가져오기 (파일 선택)
    btnImportTrigger.onclick = () => inputFileImport.click();
    inputFileImport.onchange = (e) => {
        const file = e.target.files[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = (event) => {
            try {
                const importedData = JSON.parse(event.target.result);
                if (confirm("파일에서 데이터를 불러오시겠습니까? 기존 데이터와 합쳐집니다. (최신 수정본 우선)")) {
                    data = mergeData(data, importedData);
                    saveData();
                    alert("데이터를 성공적으로 불러왔습니다!");
                }
            } catch (err) {
                alert("올바른 JSON 파일이 아닙니다.");
            }
        };
        reader.readAsText(file);
    };

    // 3. 서버(GitHub)에 있는 data.json 자동 감지
    async function checkServerData() {
        try {
            const response = await fetch('./data.json', { cache: 'no-store' });
            if (response.ok) {
                const serverData = await response.json();
                const serverStr = JSON.stringify(serverData);
                const localStr = JSON.stringify(data);

                if (serverStr !== localStr) {
                    if (confirm("GitHub 서버에서 새로운 데이터 파일(data.json)이 감지되었습니다. 업데이트하시겠습니까? (최신 수정본 우선 병합)")) {
                        // 타임스탬프 기반 병합 적용
                        data = mergeData(data, serverData);
                        saveData();
                    }
                }
            }
        } catch (e) {
            // data.json이 없으면 조용히 넘어감
        }
    }

    render();

    // 초기 실행 시 Firebase Auth 초기화 및 기존 로그인 세션 자동 복원
    initFirebase();
    
    // 2초 후 서버 데이터(data.json) 한번 체크
    setTimeout(checkServerData, 2000);
});
