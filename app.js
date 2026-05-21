// 【重要】あなたのSupabaseのURLとAnon Keyに書き換えてください
const SUPABASE_URL = "https://fbrswhkbjhwmadnogowz.supabase.co";
const SUPABASE_KEY = "sb_publishable_zBIvTbmDYSANKdAfvWA9fA_9_6fMGA3";

const supabase = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

// 状態管理変数
let localStream = null;
let myId = Math.random().toString(36).substring(2, 9); // ランダムなユーザーIDを生成
let currentRoomCode = null;
let channel = null;
let peerConnections = {}; // 他の参加者との接続を保持するオブジェクト
let isMuted = false;

// WebRTC用の無料STUNサーバー（接続の仲介用）
const rtcConfig = {
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
};

// 10人通話でもノイズを極限まで減らし、音質を最高にするためのマイク設定
const audioConstraints = {
    audio: {
        echoCancellation: true, // エコーキャンセラー
        noiseSuppression: true, // ノイズサプレッション
        autoGainControl: true,  // 自動ゲイン制御（音量均一化）
    },
    video: false // 音声のみに絞って通信帯域を劇的に節約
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

userIdTag.innerText = `Your ID: ${myId}`;

// 入室ボタンクリック時
joinBtn.addEventListener('click', async () => {
    const roomCode = roomCodeInput.value.trim().toUpperCase();
    const pin = pinInput.value.trim();

    if (!roomCode || !pin) {
        loginError.innerText = "部屋コードとPINを入力してください。";
        return;
    }

    try {
        // 1. Supabaseから該当の部屋があるか検索
        let { data: room, error } = await supabase
            .from('rooms')
            .select('*')
            .eq('room_code', roomCode)
            .single();

        if (error || !room) {
            // 部屋がなければ、新しく自動作成（誰でも即座に部屋を作れる親切設計）
            const { error: createError } = await supabase
                .from('rooms')
                .insert([{ room_code: roomCode, pin: pin }]);
            
            if (createError) throw createError;
        } else {
            // 部屋が存在した場合、PINコードが合っているか確認
            if (room.pin !== pin) {
                loginError.innerText = "PINコードが正しくありません。";
                return;
            }
        }

        // 2. マイクの取得（音質最適化）
        localStream = await navigator.mediaDevices.getUserMedia(audioConstraints);
        
        // 3. 通話ルームへの参加処理
        currentRoomCode = roomCode;
        enterRoom();

    } catch (err) {
        console.error(err);
        loginError.innerText = "エラーが発生しました。マイクの許可を確認してください。";
    }
});

// 通話画面への切り替えとシグナリング開始
function enterRoom() {
    loginCard.classList.add('hidden');
    roomCard.classList.remove('hidden');
    roomTitle.innerText = `部屋: ${currentRoomCode}`;

    // Supabase Realtimeを使ったシグナリングチャネルの作成
    channel = supabase.channel(`room_${currentRoomCode}`, {
        config: { presence: { key: myId } }
    });

    // メッセージ（WebRTCの信号）を受信したときの処理
    channel.on('broadcast', { event: 'webrtc-signal' }, async ({ payload }) => {
        if (payload.target !== myId) return; // 自分宛てじゃない信号は無視

        const senderId = payload.sender;

        if (payload.type === 'offer') {
            // 相手からの接続要求(Offer)を受信
            const pc = createPeerConnection(senderId);
            await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);

            // 相手に応答(Answer)を返す
            sendSignal(senderId, { type: 'answer', sdp: answer });

        } else if (payload.type === 'answer') {
            // 送ったOfferに対する返答(Answer)を受信
            const pc = peerConnections[senderId];
            if (pc) {
                await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
            }
        } else if (payload.type === 'candidate') {
            // 回線経路情報(ICE Candidate)を受信
            const pc = peerConnections[senderId];
            if (pc && payload.candidate) {
                await pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
            }
        }
    });

    // 誰かが部屋に入ってきた・出ていった（Presence機能）の検知
    channel.on('presence', { event: 'sync' }, () => {
        const state = channel.presenceState();
        updateUserList(state);
    });

    channel.on('presence', { event: 'join' }, ({ newPresets }) => {
        newPresets.forEach(presence => {
            if (presence.presence_ref !== myId) {
                // 新しい人に自分から接続(Offer)を仕掛ける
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

// WebRTCピア接続の作成（ここが音質と接続の要）
function createPeerConnection(targetUserId) {
    if (peerConnections[targetUserId]) return peerConnections[targetUserId];

    const pc = new RTCPeerConnection(rtcConfig);
    peerConnections[targetUserId] = pc;

    // 自分のマイク音声を接続に追加
    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));

    // 相手の音声ストリームが届いたとき、スピーカーから出力する処理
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

    // 自分の経路情報が見つかったら相手に教える
    pc.onicecandidate = (event) => {
        if (event.candidate) {
            sendSignal(targetUserId, { type: 'candidate', candidate: event.candidate });
        }
    };

    return pc;
}

// 信号を送信する補助関数
function sendSignal(targetUserId, payload) {
    channel.send({
        type: 'broadcast',
        event: 'webrtc-signal',
        payload: { ...payload, sender: myId, target: targetUserId }
    });
}

// 画面上のユーザー一覧を更新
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

// ミュートボタン
muteBtn.addEventListener('click', () => {
    isMuted = !isMuted;
    localStream.getAudioTracks().forEach(track => track.enabled = !isMuted);
    muteBtn.innerText = isMuted ? "マイクを解除" : "マイクをミュート";
    muteBtn.classList.toggle('btn-danger', isMuted);
});

// 退室ボタン
leaveBtn.addEventListener('click', () => {
    location.reload(); // ページをリロードして全ての接続を完全にリセット（一番確実）
});