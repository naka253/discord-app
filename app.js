// 【重要】あなたのSupabaseのURLとAnon Keyに書き換えてください
const SUPABASE_URL = "https://fbrswhkbjhwmadnogowz.supabase.co";
const SUPABASE_KEY = "sb_publishable_zBIvTbmDYSANKdAfvWA9fA_9_6fMGA3...";

// 画面にログを表示するデバッグ関数
function log(message, isError = false) {
    const logDiv = document.getElementById('debug-log');
    if (logDiv) {
        const color = isError ? '#ff4444' : '#00ff00';
        logDiv.innerHTML += `<p style="color: ${color}; margin-bottom: 4px;">[${new Date().toLocaleTimeString()}] ${message}</p>`;
        logDiv.scrollTop = logDiv.scrollHeight;
    }
    console.log(message);
}

// 画面がロードされた瞬間に動く初期化チェック
let supabase = null;
try {
    log("システム起動中...");
    if (!window.supabase) {
        throw new Error("Supabaseのライブラリ（CDN）がブラウザに読み込まれていません。ネットワークかAdBlock等の拡張機能を確認してください。");
    }
    if (SUPABASE_URL.includes("xxxxxx")) {
        throw new Error("SUPABASE_URL が初期値(xxxxxx)のままです。ご自身のURLに書き換えてください。");
    }
    
    // 初期化
    supabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
    log("Supabaseの初期化に成功しました。");
} catch (e) {
    log(`【致命的エラー】${e.message}`, true);
}

// 状態管理変数
let localStream = null;
let myId = Math.random().toString(36).substring(2, 9);
let currentRoomCode = null;
let channel = null;
let peerConnections = {};
let isMuted = false;

const rtcConfig = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };
const audioConstraints = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false };

// DOM要素の取得
const loginCard = document.getElementById('login-card');
const roomCard = document.getElementById('room-card');
const roomCodeInput = document.getElementById('room-code-input');
const pinInput = document.getElementById('pin-input');
const joinBtn = document.getElementById('join-btn');
const loginError = document.getElementById('login-error');
const roomTitle = document.getElementById('room-title');
const userIdTag = document.getElementById('user-id-tag');
const userList = document.getElementById('user-list');
const memberCount = document.getElementById('member-count');
const muteBtn = document.getElementById('mute-btn');
const leaveBtn = document.getElementById('leave-btn');
const remoteAudios = document.getElementById('remote-audios');

if (userIdTag) userIdTag.innerText = `Your ID: ${myId}`;

// 入室ボタンクリック時
joinBtn.addEventListener('click', async () => {
    log("入室ボタンが押されました。処理を開始します。");
    loginError.style.color = "#dbdee1";
    loginError.innerText = "1/3 マイクの準備中...";
    
    const roomCode = roomCodeInput.value.trim().toUpperCase();
    const pin = pinInput.value.trim();

    if (!roomCode || !pin) {
        loginError.style.color = "#da373c";
        loginError.innerText = "部屋コードとPINを入力してください。";
        log("入力エラー: 部屋コードまたはPINが空です。", true);
        return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        loginError.style.color = "#da373c";
        loginError.innerText = "HTTPS接続が必要です。";
        log("セキュリティエラー: 接続がHTTPSではないためマイクを使用できません。", true);
        return;
    }

    try {
        log("マイクのアクセス許可を要求中...");
        localStream = await navigator.mediaDevices.getUserMedia(audioConstraints);
        log("マイクの取得に成功しました。");

        loginError.innerText = "2/3 データベースを確認中...";
        log(`データベース接続開始 (部屋: ${roomCode})`);

        // Supabaseの確認
        let { data: room, error } = await supabase
            .from('rooms')
            .select('*')
            .eq('room_code', roomCode)
            .maybeSingle();

        if (error) {
            throw new Error(`Supabase通信エラー: ${error.message}`);
        }

        if (!room) {
            log("部屋が存在しないため、新規作成します。");
            const { error: createError } = await supabase
                .from('rooms')
                .insert([{ room_code: roomCode, pin: pin }]);
            
            if (createError) throw new Error(`部屋作成失敗: ${createError.message}`);
            log("新規部屋の作成に成功しました。");
        } else {
            log("既存の部屋を発見。PINコードを照合中...");
            if (room.pin !== pin) {
                loginError.style.color = "#da373c";
                loginError.innerText = "PINコードが正しくありません。";
                log("認証エラー: PINコードが一致しません。", true);
                localStream.getTracks().forEach(track => track.stop());
                return;
            }
            log("PINコードの照合に成功しました。");
        }
        
        loginError.innerText = "3/3 通話サーバーに接続中...";
        currentRoomCode = roomCode;
        enterRoom();

    } catch (err) {
        loginError.style.color = "#da373c";
        loginError.innerText = "接続に失敗しました。下のログを確認してください。";
        log(`【エラー詳細】${err.message}`, true);
        if (localStream) {
            localStream.getTracks().forEach(track => track.stop());
        }
    }
});

function enterRoom() {
    log("通話画面へ切り替えます。");
    loginCard.classList.add('hidden');
    roomCard.classList.remove('hidden');
    roomTitle.innerText = `部屋: ${currentRoomCode}`;
    loginError.innerText = "";

    log("Supabase Realtime シグナリングを開始...");
    channel = supabase.channel(`room_${currentRoomCode}`, {
        config: { presence: { key: myId } }
    });

    channel.on('broadcast', { event: 'webrtc-signal' }, async ({ payload }) => {
        if (payload.target !== myId) return; 
        const senderId = payload.sender;

        if (payload.type === 'offer') {
            log(`[WebRTC] ${senderId} から接続要求(Offer)を受信`);
            const pc = createPeerConnection(senderId);
            await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            sendSignal(senderId, { type: 'answer', sdp: answer });
        } else if (payload.type === 'answer') {
            log(`[WebRTC] ${senderId} から応答(Answer)を受信`);
            const pc = peerConnections[senderId];
            if (pc) {
                await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
            }
        } else if (payload.type === 'candidate') {
            const pc = peerConnections[senderId];
            if (pc && payload.candidate) {
                await pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
            }
        }
    });

    channel.on('presence', { event: 'sync' }, () => {
        const state = channel.presenceState();
        updateUserList(state);
    });

    channel.on('presence', { event: 'join' }, ({ newPresets }) => {
        newPresets.forEach(presence => {
            if (presence.presence_ref !== myId) {
                log(`[ユーザー入室] 新しいメンバー ${presence.presence_ref} に接続を仕掛けます`);
                const pc = createPeerConnection(presence.presence_ref);
                pc.createOffer().then(offer => {
                    pc.setLocalDescription(offer);
                    sendSignal(presence.presence_ref, { type: 'offer', sdp: offer });
                });
            }
        });
    });

    channel.subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
            log("通話サーバー（Realtime）への接続が完了しました！");
            await channel.track({ online_at: new Date().toISOString(), isMuted: isMuted });
        } else {
            log(`通話サーバー状態変更: ${status}`);
        }
    });
}

function createPeerConnection(targetUserId) {
    if (peerConnections[targetUserId]) return peerConnections[targetUserId];

    const pc = new RTCPeerConnection(rtcConfig);
    peerConnections[targetUserId] = pc;

    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));

    pc.ontrack = (event) => {
        log(`[音声出力] ユーザー ${targetUserId} の音声ストリームを受信しました`);
        let audioEl = document.getElementById(`audio_${targetUserId}`);
        if (!audioEl) {
            audioEl = document.createElement('audio');
            audioEl.id = `audio_${targetUserId}`;
            audioEl.autoplay = true;
            remoteAudios.appendChild(audioEl);
        }
        audioEl.srcObject = event.streams[0];
    };

    pc.onicecandidate = (event) => {
        if (event.candidate) {
            sendSignal(targetUserId, { type: 'candidate', candidate: event.candidate });
        }
    };

    return pc;
}

function sendSignal(targetUserId, payload) {
    channel.send({
        type: 'broadcast',
        event: 'webrtc-signal',
        payload: { ...payload, sender: myId, target: targetUserId }
    });
}

function updateUserList(presenceState) {
    userList.innerHTML = '';
    const userIds = Object.keys(presenceState);
    memberCount.innerText = userIds.length;

    userIds.forEach(id => {
        const userItem = document.createElement('div');
        userItem.className = 'user-item';
        const infoSpan = document.createElement('span');
        infoSpan.innerHTML = `<span class="status-dot"></span> ${id === myId ? id + ' (あなた)' : id}`;
        userItem.appendChild(infoSpan);
        userList.appendChild(userItem);
    });
}

muteBtn.addEventListener('click', () => {
    isMuted = !isMuted;
    localStream.getAudioTracks().forEach(track => track.enabled = !isMuted);
    muteBtn.innerText = isMuted ? "マイクを解除" : "マイクをミュート";
    muteBtn.classList.toggle('btn-danger', isMuted);
});

leaveBtn.addEventListener('click', () => {
    location.reload(); 
});