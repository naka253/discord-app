// 【重要】あなたのSupabaseのURLとAnon Keyに書き換えてください
const SUPABASE_URL = "https://fbrswhkbjhwmadnogowz.supabase.co";
const SUPABASE_KEY = "sb_publishable_zBIvTbmDYSANKdAfvWA9fA_9_6fMGA3";

// エラー回避のため、window.supabase を明示して初期化します
const supabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

// 状態管理変数
let localStream = null;
let myId = Math.random().toString(36).substring(2, 9); // ランダムなユーザーIDを生成
let currentRoomCode = null;
let channel = null;
let peerConnections = {}; // 他の参加者との接続を保持するオブジェクト
let isMuted = false;

// WebRTC用の無料STUNサーバー
const rtcConfig = {
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
};

// 10人通話でもノイズを極限まで減らし、音質を最高にするためのマイク設定
const audioConstraints = {
    audio: {
        echoCancellation: true, 
        noiseSuppression: true, 
        autoGainControl: true,  
    },
    video: false 
};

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
    loginError.innerText = "接続中..."; // 状態を表示
    const roomCode = roomCodeInput.value.trim().toUpperCase();
    const pin = pinInput.value.trim();

    if (!roomCode || !pin) {
        loginError.innerText = "部屋コードとPINを入力してください。";
        return;
    }

    // カメラ・マイクのブラウザセキュリティ制限チェック
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        loginError.innerText = "エラー: 安全な接続(HTTPS)でアクセスしてください。";
        return;
    }

    try {
        // 1. マイクの取得を先に試みる（ここでブラウザの許可ポップアップが出ます）
        localStream = await navigator.mediaDevices.getUserMedia(audioConstraints);

        // 2. Supabaseから該当の部屋があるか検索
        let { data: room, error } = await supabase
            .from('rooms')
            .select('*')
            .eq('room_code', roomCode)
            .maybeSingle(); // エラーを出さない安全な取得方法に変更

        if (!room) {
            // 部屋がなければ新しく自動作成
            const { error: createError } = await supabase
                .from('rooms')
                .insert([{ room_code: roomCode, pin: pin }]);
            
            if (createError) throw createError;
        } else {
            // 部屋が存在した場合、PINコードを確認
            if (room.pin !== pin) {
                loginError.innerText = "PINコードが正しくありません。";
                // マイクを一旦止める
                localStream.getTracks().forEach(track => track.stop());
                return;
            }
        }
        
        // 3. 通話ルームへの参加処理
        currentRoomCode = roomCode;
        enterRoom();

    } catch (err) {
        console.error(err);
        loginError.innerText = "接続エラー、またはマイクの許可が拒否されました。";
    }
});

// 通話画面への切り替えとシグナリング開始
function enterRoom() {
    loginCard.classList.add('hidden');
    roomCard.classList.remove('hidden');
    roomTitle.innerText = `部屋: ${currentRoomCode}`;
    loginError.innerText = "";

    // Supabase Realtimeを使ったシグナリングチャネルの作成
    channel = supabase.channel(`room_${currentRoomCode}`, {
        config: { presence: { key: myId } }
    });

    // メッセージ（WebRTCの信号）を受信したときの処理
    channel.on('broadcast', { event: 'webrtc-signal' }, async ({ payload }) => {
        if (payload.target !== myId) return; 

        const senderId = payload.sender;

        if (payload.type === 'offer') {
            const pc = createPeerConnection(senderId);
            await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            sendSignal(senderId, { type: 'answer', sdp: answer });

        } else if (payload.type === 'answer') {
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

    // メンバーの入退室を検知
    channel.on('presence', { event: 'sync' }, () => {
        const state = channel.presenceState();
        updateUserList(state);
    });

    channel.on('presence', { event: 'join' }, ({ newPresets }) => {
        newPresets.forEach(presence => {
            if (presence.presence_ref !== myId) {
                const pc = createPeerConnection(presence.presence_ref);
                pc.createOffer().then(offer => {
                    pc.setLocalDescription(offer);
                    sendSignal(presence.presence_ref, { type: 'offer', sdp: offer });
                });
            }
        });
    });

    // チャネルの有効化と自分の存在を通知
    channel.subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
            await channel.track({ online_at: new Date().toISOString(), isMuted: isMuted });
        }
    });
}

function createPeerConnection(targetUserId) {
    if (peerConnections[targetUserId]) return peerConnections[targetUserId];

    const pc = new RTCPeerConnection(rtcConfig);
    peerConnections[targetUserId] = pc;

    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));

    pc.ontrack = (event) => {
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