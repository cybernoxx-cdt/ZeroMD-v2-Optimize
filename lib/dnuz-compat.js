// Dnuz compatibility shims — @dnuzi/baileys 0.2.3
// ============================================================
// Everything in this file exists because Dnuz 0.2.3 does NOT export the
// previous-engine helper it replaces. Each shim is the SMALLEST faithful port of
// the previous engine's behaviour the bot relied on, with its source noted. Nothing
// here re-adds anything the user had removed (notably: NO GraphQL ban
// lookup — see mobileRegisterExists / check-status.js).
//
// What Dnuz DOES provide natively (no shim needed):
// - makeWASocket, useMultiFileAuthState, useSingleFileAuthState,
//   useSqliteAuthState, useMongoDBAuthState, DisconnectReason,
//   extractMessageContent, createCommandEngine, Browsers,
//   fetchLatestBaileysVersion, isJidGroup, jidDecode, jidNormalizedUser,
//   makeCacheableSignalKeyStore, Button, sendStatus (socket method),
//   sendTable (AI Rich socket method), sendStickerReact, VoIP engine.
// - NO antiban wrapper exists in Dnuz, so there is no antiban option to
//   disable and no options.circuitBreaker hazard (lib/reply.js still
//   passes an explicit {} out of caution).
// - performanceMode is 'balanced' | 'high' | 'low-memory' | 'nano' —
//   there is no 'ultra-low-latency'; index.js uses 'high'.
// - statusAutoSeen / statusAutoReact are replaced by the single
//   `autoStatus` socket option (left false; plugins/status.js owns it).
// - viewOnceCache is replaced by `cacheViewOnce` (default true).
// - autoAndroidIdentity is replaced by `androidLogin` (default true).
// - Dnuz NEVER auto-reconnects: end() destroys the socket, so index.js
//   restarts via start() on the reconnect-policy backoff for every
//   non-terminal close.
// - sendPrivateRelay is NOT native — shimmed below (ensurePrivateRelay,
//   a faithful port of the previous engine's lib/Socket/spr.js on Dnuz socket
//   primitives). .step stays unavailable: Dnuz has no sendMetaStep.

import { prepareWAMessageMedia } from '@dnuzi/baileys';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

// ─── Registration-endpoint helpers ─────────────────────────────────────
// Port of the previous engine's lib/Utils/check-status.js
// (mobileRegisterExists + parsePhoneNumberParts). Dnuz exports neither.
// They call WhatsApp's own registration service (v.whatsapp.net/v2/exist)
// directly — no socket needed. The GraphQL getBanDetails() helper from
// the same previous-engine file is DELIBERATELY NOT ported (removed at the user's
// word, Dec 17); check-status.js reports banType 'unknown' instead.

const DEFAULT_UA = 'WhatsApp/2.25.19.83 Android/14 Device/Google-Pixel_8';
const COMMON_COUNTRY_CODES = [
    '998', '996', '995', '994', '993', '992', '977', '976', '975', '974',
    '973', '972', '971', '970', '968', '967', '966', '965', '964', '963',
    '962', '961', '960', '886', '880', '856', '855', '853', '852', '850',
    '692', '691', '690', '689', '688', '687', '686', '685', '683', '682',
    '681', '680', '679', '678', '677', '676', '675', '674', '673', '672',
    '670', '599', '598', '597', '596', '595', '594', '593', '592', '591',
    '590', '509', '508', '507', '506', '505', '504', '503', '502', '501',
    '500', '423', '421', '420', '389', '387', '386', '385', '383', '382',
    '381', '380', '378', '377', '376', '375', '374', '373', '372', '371',
    '370', '359', '358', '357', '356', '355', '354', '353', '352', '351',
    '350', '299', '298', '297', '291', '290', '269', '268', '267', '266',
    '265', '264', '263', '262', '261', '260', '258', '257', '256', '255',
    '254', '253', '252', '251', '250', '249', '248', '247', '246', '245',
    '244', '243', '242', '241', '240', '239', '238', '237', '236', '235',
    '234', '233', '232', '231', '230', '229', '228', '227', '226', '225',
    '224', '223', '222', '221', '220', '218', '216', '213', '212', '211',
    '98', '95', '94', '93', '92', '91', '90', '86', '84', '82', '81', '66',
    '65', '64', '63', '62', '61', '60', '58', '57', '56', '55', '54', '53',
    '52', '51', '49', '48', '47', '46', '45', '44', '43', '41', '40', '39',
    '36', '34', '33', '32', '31', '30', '27', '20', '7', '1'
];

const buildRegistrationParams = (cc, phoneNumber) => {
    const idBytes = randomBytes(16);
    const id = encodeURIComponent(idBytes.toString('latin1'));
    const fdid = randomUUID();
    const expidBytes = randomBytes(16);
    const expid = encodeURIComponent(expidBytes.toString('base64'));
    const authkeyBytes = randomBytes(32);
    const authkey = encodeURIComponent(authkeyBytes.toString('base64'));
    const eRegid = encodeURIComponent(Buffer.from(new Uint32Array([Math.floor(Math.random() * 1000000) + 1]).buffer).toString('base64'));
    const eKeytype = encodeURIComponent(Buffer.from([5]).toString('base64'));
    const eIdent = encodeURIComponent(randomBytes(32).toString('base64'));
    const eSkeyId = encodeURIComponent(Buffer.from([0, 0, 1]).toString('base64'));
    const eSkeyVal = encodeURIComponent(randomBytes(32).toString('base64'));
    const eSkeySig = encodeURIComponent(randomBytes(64).toString('base64'));
    const tokenString = `PdA2DJyKoUrwLw1HK6eiH96865249210${phoneNumber}`;
    const token = createHash('md5').update(tokenString).digest('hex');
    const simMcc = String(Math.floor(Math.random() * 600) + 200).padStart(3, '0');
    const simMnc = String(Math.floor(Math.random() * 90) + 1).padStart(3, '0');
    return `cc=${cc}&in=${phoneNumber}&lc=US&lg=en&sim_mcc=${simMcc}&sim_mnc=${simMnc}&method=sms&token=${token}&id=${id}&fdid=${fdid}&expid=${expid}&authkey=${authkey}&e_regid=${eRegid}&e_keytype=${eKeytype}&e_ident=${eIdent}&e_skey_id=${eSkeyId}&e_skey_val=${eSkeyVal}&e_skey_sig=${eSkeySig}`;
};

export const mobileRegisterExists = async (cc, phoneNumber, options = {}) => {
    const query = buildRegistrationParams(cc, phoneNumber);
    const url = `https://v.whatsapp.net/v2/exist?${query}`;
    const res = await fetch(url, {
        method: 'GET',
        headers: {
            'User-Agent': options.userAgent || DEFAULT_UA,
            Accept: 'application/json'
        },
        signal: options.signal ?? AbortSignal.timeout?.(options.timeoutMs ?? 15000)
    });
    const text = await res.text();
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`Invalid response from v.whatsapp.net: ${text.slice(0, 160)}`);
    }
};

export const parsePhoneNumberParts = async (phone) => {
    const raw = String(phone ?? '').trim();
    const cleaned = raw.replace(/\D/g, '');
    if (!cleaned || cleaned.length < 7) {
        return null;
    }
    try {
        const mod = await import('libphonenumber-js');
        const parsePhoneNumberFromString = mod.parsePhoneNumberFromString || mod.default;
        if (typeof parsePhoneNumberFromString === 'function') {
            const parsed = parsePhoneNumberFromString(`+${cleaned}`);
            if (parsed?.isValid?.()) {
                return {
                    cc: parsed.countryCallingCode,
                    in: parsed.nationalNumber,
                    full: cleaned
                };
            }
        }
    } catch {
        // libphonenumber-js is optional; fall back to built-in prefix table below
    }
    const matchedCode = COMMON_COUNTRY_CODES.find(code => cleaned.startsWith(code) && cleaned.length > code.length + 4);
    if (!matchedCode) {
        return null;
    }
    return {
        cc: matchedCode,
        in: cleaned.slice(matchedCode.length),
        full: cleaned
    };
};

// ─── Button header image ───────────────────────────────────────────────
// Dnuz's Button.setImage(url) stores the URL verbatim in the header
// imageMessage — it never uploads, so a Buffer there would be sent as a
// (broken) URL string. The previous engine's builder uploaded internally; Dnuz does
// not. Upload the Buffer first with Dnuz's own prepareWAMessageMedia
// (same path sendMessage uses) and pass the returned imageMessage fields
// to setImage(url, imageMessage). Returns a PLAIN object (not a
// protobufjs instance) so the Button's spread + proto encoder see plain
// values only.
export async function prepareButtonImage(sock, imageBuffer) {
    if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) {
        throw new Error('prepareButtonImage: expected a non-empty image Buffer');
    }
    const upload = sock?.waUploadToServer;
    if (typeof upload !== 'function') {
        throw new Error('prepareButtonImage: sock.waUploadToServer is not available');
    }
    const { imageMessage } = await prepareWAMessageMedia(
        { image: imageBuffer },
        { upload, mediaCache: sock.mediaCache }
    );
    if (!imageMessage?.url) {
        throw new Error('prepareButtonImage: upload returned no image URL');
    }
    return {
        url: imageMessage.url,
        mimetype: imageMessage.mimetype,
        fileSha256: imageMessage.fileSha256,
        fileLength: imageMessage.fileLength,
        mediaKey: imageMessage.mediaKey,
        fileEncSha256: imageMessage.fileEncSha256,
        directPath: imageMessage.directPath,
        mediaKeyTimestamp: imageMessage.mediaKeyTimestamp,
        jpegThumbnail: imageMessage.jpegThumbnail,
        width: imageMessage.width,
        height: imageMessage.height,
    };
}

// ─── Private Relay (sendPrivateRelay) ────────────────────────────────────
// Dnuz 0.2.3 ships NO sendPrivateRelay — .pr/.prx replied "not available".
// This is a faithful port of the previous engine's lib/Socket/spr.js
// (sPR + makePrivateRelay), re-implemented on Dnuz socket primitives.
// It is feasible ONLY because Dnuz exposes every internal sPR depends on:
//   sock.sendNode, sock.groupMetadata, sock.getUSyncDevices,
//   sock.assertSessions, sock.createParticipantNodes (same signature and
//   dsmMessage semantics as the previous engine's), sock.waUploadToServer,
//   sock.profilePictureUrl, sock.upsertMessage,
//   sock.authState.creds.me + sock.authState.keys.get('tctoken', …),
//   sock.signalRepository.lidMapping.getLIDForPN/getPNForLID, and the
//   package-root exports proto, Curve, encodeNewsletterMessage,
//   encodeSignedDeviceIdentity, encodeWAMessage, generateMessageIDV2,
//   generateParticipantHashV2, generateWAMessage, normalizeMessageContent,
//   getMessageReportingToken, shouldIncludeReportingToken, jidDecode,
//   jidEncode, isLidUser, isHostedLidUser, isHostedPnUser.
// Two previous-engine-only accesses are adapted, not re-implemented:
//   - conn.cachedGroupMetadata: Dnuz keeps it in socket config, not on
//     the socket — the shim passes undefined, so sPR falls back to
//     sock.groupMetadata(jid) (exactly what the previous engine's code does when the
//     cache misses).
//   - conn.patchMessageBeforeSending: Dnuz exposes it as
//     sock.getPatchMessageBeforeSending() — the shim reads it once and
//     passes the function (or null) through.
// Boom is dropped (plain Error instead); everything else — including the
// group sender-key crypto (generateSigningKeyPair / encryptGroupMessage /
// createSKDM, pure Curve math) — is ported verbatim.
// The shim attaches sock.sendPrivateRelay + sock.relayPrivateMessage.
// It does NOT touch .step: Dnuz has no sendMetaStep anywhere, so .step
// stays unavailable (see plugins/step.js).
import {
    Curve,
    encodeNewsletterMessage,
    encodeSignedDeviceIdentity,
    encodeWAMessage,
    generateMessageIDV2,
    generateParticipantHashV2,
    generateWAMessage,
    getMessageReportingToken,
    isHostedLidUser,
    isHostedPnUser,
    isLidUser,
    jidDecode,
    jidEncode,
    normalizeMessageContent,
    proto,
    shouldIncludeReportingToken,
} from '@dnuzi/baileys';
import crypto from 'node:crypto';

function sprEncodeVarint(value) {
    const bytes = [];
    while (value >= 128) {
        bytes.push((value & 127) | 128);
        value >>>= 7;
    }
    bytes.push(value);
    return Buffer.from(bytes);
}

function sprGenerateSigningKeyPair() {
    const keys = Curve.generateKeyPair();
    const pubBuffer = Buffer.concat([Buffer.from([0x05]), Buffer.from(keys.public)]);
    return { privateKey: Buffer.from(keys.private), publicKey: pubBuffer };
}

function sprGetMessageKey(seed) {
    const messageKey = crypto.createHmac('sha256', seed).update(Buffer.from([0x01])).digest();
    const salt = Buffer.alloc(32, 0);
    const info = Buffer.from('WhisperGroup');
    const prk = crypto.createHmac('sha256', salt).update(messageKey).digest();
    const t1 = crypto.createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([0x01])])).digest();
    const t2 = crypto.createHmac('sha256', prk).update(Buffer.concat([t1, info, Buffer.from([0x02])])).digest();
    const okm = Buffer.concat([t1, t2]);
    const iv = okm.slice(0, 16);
    const cipherKey = okm.slice(16, 48);
    return { iv, cipherKey };
}

// Reporting token uses the stock Baileys implementation (HMAC from the
// messageSecret), so the message stays verifiable/reportable like a
// normal message.
async function sprBuildReportingNode(message, msgId, remoteJid) {
    if (!message.messageContextInfo) message.messageContextInfo = {};
    if (!Buffer.isBuffer(message.messageContextInfo.messageSecret) || message.messageContextInfo.messageSecret.length !== 32) {
        message.messageContextInfo.messageSecret = crypto.randomBytes(32);
    }
    if (!shouldIncludeReportingToken(message)) return null;
    const encoded = proto.Message.encode(message).finish();
    return getMessageReportingToken(encoded, message, { id: msgId, fromMe: true, remoteJid });
}

function sprEncryptGroupMessage(plaintext, chainSeed, privateKeyObject, keyId) {
    const iteration = 0;
    const { iv, cipherKey } = sprGetMessageKey(chainSeed);
    const cipher = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const idBuf = Buffer.concat([Buffer.from([0x08]), sprEncodeVarint(keyId)]);
    const iterBuf = Buffer.concat([Buffer.from([0x10]), sprEncodeVarint(iteration)]);
    const cipherBuf = Buffer.concat([Buffer.from([0x1A]), sprEncodeVarint(ciphertext.length), ciphertext]);
    const messageProto = Buffer.concat([idBuf, iterBuf, cipherBuf]);
    const messageToSign = Buffer.concat([Buffer.from([0x33]), messageProto]);
    const signature = Curve.sign(privateKeyObject, messageToSign);
    return Buffer.concat([messageToSign, Buffer.from(signature)]);
}

function sprCreateSKDM(keyId, iteration, chainSeed, signingPubKey) {
    const idBuf = Buffer.concat([Buffer.from([0x08]), sprEncodeVarint(keyId)]);
    const iterBuf = Buffer.concat([Buffer.from([0x10]), sprEncodeVarint(iteration)]);
    const chainBuf = Buffer.concat([Buffer.from([0x1A]), sprEncodeVarint(chainSeed.length), chainSeed]);
    const signBuf = Buffer.concat([Buffer.from([0x22]), sprEncodeVarint(signingPubKey.length), signingPubKey]);
    const message = Buffer.concat([idBuf, iterBuf, chainBuf, signBuf]);
    return Buffer.concat([Buffer.from([0x33]), message]);
}

const sprGetMediaType = (message) => {
    if (message.imageMessage) return 'image';
    if (message.videoMessage) return message.videoMessage.gifPlayback ? 'gif' : 'video';
    if (message.audioMessage) return message.audioMessage.ptt ? 'ptt' : 'audio';
    if (message.contactMessage) return 'vcard';
    if (message.documentMessage) return 'document';
    if (message.contactsArrayMessage) return 'contact_array';
    if (message.liveLocationMessage) return 'livelocation';
    if (message.stickerMessage) return 'sticker';
    if (message.listMessage) return 'list';
    if (message.listResponseMessage) return 'list_response';
    if (message.buttonsResponseMessage) return 'buttons_response';
    if (message.orderMessage) return 'order';
    if (message.productMessage) return 'product';
    if (message.interactiveResponseMessage) return 'native_flow_response';
    if (message.groupInviteMessage) return 'url';
    return '';
};

const sprGetMessageType = (message) => {
    const normalizedMessage = normalizeMessageContent(message);
    if (!normalizedMessage) return 'text';
    if (normalizedMessage.reactionMessage || normalizedMessage.encReactionMessage) return 'reaction';
    if (
        normalizedMessage.pollCreationMessage ||
        normalizedMessage.pollCreationMessageV2 ||
        normalizedMessage.pollCreationMessageV3 ||
        normalizedMessage.pollUpdateMessage
    ) return 'poll';
    if (normalizedMessage.eventMessage) return 'event';
    if (sprGetMediaType(normalizedMessage) !== '') return 'media';
    return 'text';
};

async function sprRelay(conn, jid, message, {
    messageId: msgId,
    additionalAttributes,
    useUserDevicesCache,
    useCachedGroupMetadata,
    statusJidList,
    additionalNodes,
    targetMe,
    mode = 'exclude',
    target = [],
    hideDecryptFail = true,
    deviceMode = 'all',
} = {}) {
    const meId = conn.authState.creds.me.id;
    const meLid = conn.authState.creds.me?.lid;

    const getLidForPn = async (pnJid) => {
        try {
            return await conn.signalRepository?.lidMapping?.getLIDForPN(pnJid);
        } catch {
            return null;
        }
    };

    const getPnForLid = async (lidJid) => {
        try {
            return await conn.signalRepository?.lidMapping?.getPNForLID(lidJid);
        } catch {
            return null;
        }
    };

    const processFilters = async (list) => {
        const rules = [];
        if (!Array.isArray(list)) return rules;
        for (const item of list) {
            if (!item) continue;
            const decoded = jidDecode(item);
            if (!decoded) continue;

            const hasDevice = item.includes(':');
            const targetDevice = hasDevice ? (decoded.device !== undefined ? decoded.device : 0) : null;

            rules.push({
                user: decoded.user,
                device: targetDevice,
                server: decoded.server,
            });

            if (decoded.server === 's.whatsapp.net') {
                const lidJid = await getLidForPn(item);
                if (lidJid) {
                    const lidDecoded = jidDecode(lidJid);
                    if (lidDecoded) {
                        rules.push({
                            user: lidDecoded.user,
                            device: targetDevice,
                            server: lidDecoded.server,
                        });
                    }
                }
            } else if (decoded.server === 'lid') {
                const pnJid = await getPnForLid(item);
                if (pnJid) {
                    const pnDecoded = jidDecode(pnJid);
                    if (pnDecoded) {
                        rules.push({
                            user: pnDecoded.user,
                            device: targetDevice,
                            server: pnDecoded.server,
                        });
                    }
                }
            }
        }
        return rules;
    };

    const parsedTargets = await processFilters(target);

    const isMatch = (targetJid, rules) => {
        const decoded = jidDecode(targetJid);
        if (!decoded) return false;

        const targetDevice = decoded.device !== undefined ? decoded.device : 0;

        for (const rule of rules) {
            if (rule.user === decoded.user) {
                if (rule.device === null) return true;
                if (rule.device === targetDevice) return true;
            }
        }
        return false;
    };

    let shouldIncludeDeviceIdentity = false;
    const statusJid = 'status@broadcast';
    const { user, server } = jidDecode(jid);
    const isNewsletter = server === 'newsletter';
    const isGroup = server === 'g.us';
    const isStatus = jid === statusJid;
    const isGroupOrStatus = isGroup || isStatus;
    msgId = msgId || generateMessageIDV2(meId);
    useUserDevicesCache = useUserDevicesCache !== false;
    useCachedGroupMetadata = useCachedGroupMetadata !== false && !isStatus;
    const participants = [];
    const destinationJid = !isStatus ? jid : statusJid;
    const binaryNodeContent = [];
    const devices = [];

    const reportingNode = !isNewsletter && !isStatus ? await sprBuildReportingNode(message, msgId, destinationJid).catch(() => null) : null;

    const meMsg = { deviceSentMessage: { destinationJid, message }, messageContextInfo: message.messageContextInfo };
    const extraAttrs = {};
    const messages = normalizeMessageContent(message);

    if (isNewsletter) {
        const patched = conn.patchMessageBeforeSending ? await conn.patchMessageBeforeSending(message, []) : message;
        const bytes = encodeNewsletterMessage(patched);
        binaryNodeContent.push({ tag: 'plaintext', attrs: {}, content: bytes });
        const stanza = {
            tag: 'message',
            attrs: {
                to: jid,
                id: msgId,
                type: sprGetMessageType(message),
                ...(additionalAttributes || {}),
            },
            content: binaryNodeContent,
        };
        await conn.sendNode(stanza);
        return msgId;
    }

    if (hideDecryptFail === true) {
        extraAttrs['decrypt-fail'] = 'hide';
    }

    const mediaType = sprGetMediaType(messages);
    if (mediaType) extraAttrs['mediatype'] = mediaType;

    if (messages?.pinInChatMessage || messages?.reactionMessage) {
        extraAttrs['decrypt-fail'] = 'hide';
    }

    if (isGroupOrStatus) {
        let groupData = useCachedGroupMetadata && conn.cachedGroupMetadata ? await conn.cachedGroupMetadata(jid) : undefined;
        if (!(groupData && Array.isArray(groupData?.participants)) && !isStatus) groupData = await conn.groupMetadata(jid);

        if (groupData?.participants && Array.isArray(target)) {
            for (const p of groupData.participants) {
                const pId = p.id || p.jid;
                const pLid = p.lid;
                const pPn = p.phoneNumber || p.pn;
                for (const item of target) {
                    if (!item) continue;
                    const decItem = jidDecode(item);
                    if (!decItem) continue;
                    const hasDevice = item.includes(':');
                    const targetDevice = hasDevice ? (decItem.device !== undefined ? decItem.device : 0) : null;
                    if (
                        decItem.user === jidDecode(pId)?.user ||
                        (pLid && decItem.user === jidDecode(pLid)?.user) ||
                        (pPn && decItem.user === jidDecode(pPn)?.user)
                    ) {
                        for (const candidate of [pId, pLid, pPn]) {
                            const decCand = candidate ? jidDecode(candidate) : null;
                            if (decCand) {
                                parsedTargets.push({
                                    user: decCand.user,
                                    device: targetDevice,
                                    server: decCand.server,
                                });
                            }
                        }
                    }
                }
            }
        }

        const participantsList = groupData ? groupData.participants.map((p) => p.id) : [];
        if (groupData?.ephemeralDuration && groupData.ephemeralDuration > 0) {
            additionalAttributes = { ...additionalAttributes, expiration: groupData.ephemeralDuration.toString() };
        }
        if (isStatus && statusJidList) participantsList.push(...statusJidList);
        devices.push(...(await conn.getUSyncDevices(participantsList, !!useUserDevicesCache, false)));
        if (isGroup) additionalAttributes = { ...additionalAttributes, addressing_mode: groupData?.addressingMode || 'lid' };

        const patched = conn.patchMessageBeforeSending ? await conn.patchMessageBeforeSending(message) : message;
        if (Array.isArray(patched)) throw new Error('Per-jid patching is not supported in groups');
        const bytes = encodeWAMessage(patched);

        const chainSeed = crypto.randomBytes(32);
        const { privateKey: signingKey, publicKey: signingPubKey } = sprGenerateSigningKeyPair();
        const keyId = crypto.randomBytes(4).readUInt32BE(0) & 0x7FFFFFFF;

        const skmsg = sprEncryptGroupMessage(bytes, chainSeed, signingKey, keyId);
        const skdm = sprCreateSKDM(keyId, 0, chainSeed, signingPubKey);

        const senderKeyRecipients = [];
        const mePnUserDec = jidDecode(meId);
        const meLidUserDec = meLid ? jidDecode(meLid) : null;

        for (const device of devices) {
            const deviceJid = device.jid;
            const isOwnDevice = (jidDecode(deviceJid)?.user === mePnUserDec?.user) || (meLidUserDec && jidDecode(deviceJid)?.user === meLidUserDec?.user);

            let shouldSendRealKey = true;
            if (mode === 'include') {
                shouldSendRealKey = isMatch(deviceJid, parsedTargets);
            } else {
                shouldSendRealKey = !isMatch(deviceJid, parsedTargets);
            }

            if (isOwnDevice && typeof targetMe === 'boolean') {
                shouldSendRealKey = targetMe;
            }

            const decDev = jidDecode(deviceJid);
            const dId = decDev?.device !== undefined ? decDev.device : 0;
            if (deviceMode === 'primary' && dId !== 0) shouldSendRealKey = false;
            if (deviceMode === 'secondary' && dId === 0) shouldSendRealKey = false;

            if (shouldSendRealKey && !isHostedLidUser(deviceJid) && !isHostedPnUser(deviceJid) && device.device !== 99) {
                senderKeyRecipients.push(deviceJid);
            }
        }

        const groupParticipantsNodes = [];

        if (senderKeyRecipients.length > 0) {
            await conn.assertSessions(senderKeyRecipients);

            const senderKeyMsg = {
                senderKeyDistributionMessage: {
                    groupId: destinationJid,
                    axolotlSenderKeyDistributionMessage: skdm,
                },
            };
            const { nodes: skdmNodes, shouldIncludeDeviceIdentity: s1 } = await conn.createParticipantNodes(senderKeyRecipients, senderKeyMsg);
            shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1;
            groupParticipantsNodes.push(...skdmNodes);
        }

        if (groupParticipantsNodes.length > 0) {
            binaryNodeContent.push({ tag: 'participants', attrs: {}, content: groupParticipantsNodes });
        }

        binaryNodeContent.push({ tag: 'enc', attrs: { v: '2', type: 'skmsg', ...extraAttrs }, content: skmsg });
    } else {
        let ownId = isLidUser(jid) && meLid ? meLid : meId;
        const { user: ownUser } = jidDecode(ownId);
        const targetUserServer = isLidUser(jid) ? 'lid' : 's.whatsapp.net';
        devices.push({ user, device: 0, jid: jidEncode(user, targetUserServer, 0) });
        if (user !== ownUser) {
            const ownUserServer = isLidUser(jid) ? 'lid' : 's.whatsapp.net';
            const ownUserForAddressing = isLidUser(jid) && meLid ? jidDecode(meLid).user : jidDecode(meId).user;
            devices.push({ user: ownUserForAddressing, device: 0, jid: jidEncode(ownUserForAddressing, ownUserServer, 0) });
        }
        if (additionalAttributes?.['category'] !== 'peer') {
            devices.length = 0;
            const senderIdentity = isLidUser(jid) && meLid ? jidEncode(jidDecode(meLid)?.user, 'lid', undefined) : jidEncode(jidDecode(meId)?.user, 's.whatsapp.net', undefined);
            devices.push(...(await conn.getUSyncDevices([senderIdentity, jid], true, false)));
        }

        const allRecipients = [];
        const meRecipients = [];
        const otherRecipients = [];
        const mePnUserDec = jidDecode(meId);
        const meLidUserDec = meLid ? jidDecode(meLid) : null;

        for (const device of devices) {
            const deviceJid = device.jid;
            const isExactSenderDevice = deviceJid === meId || (meLid && deviceJid === meLid);
            if (isExactSenderDevice) continue;

            let shouldSend = true;
            if (mode === 'include') {
                shouldSend = isMatch(deviceJid, parsedTargets);
            } else {
                shouldSend = !isMatch(deviceJid, parsedTargets);
            }

            const isMe = (device.user === mePnUserDec?.user) || (meLidUserDec && device.user === meLidUserDec?.user);

            if (isMe && typeof targetMe === 'boolean') {
                shouldSend = targetMe;
            }

            const decDev = jidDecode(deviceJid);
            const dId = decDev?.device !== undefined ? decDev.device : 0;
            if (deviceMode === 'primary' && dId !== 0) shouldSend = false;
            if (deviceMode === 'secondary' && dId === 0) shouldSend = false;

            if (!shouldSend) continue;

            if (isMe) {
                meRecipients.push(deviceJid);
                allRecipients.push(deviceJid);
            } else {
                otherRecipients.push(deviceJid);
                allRecipients.push(deviceJid);
            }
        }

        await conn.assertSessions(allRecipients);
        const [{ nodes: meNodes, shouldIncludeDeviceIdentity: s1 }, { nodes: otherNodes, shouldIncludeDeviceIdentity: s2 }] = await Promise.all([
            conn.createParticipantNodes(meRecipients, meMsg || message, extraAttrs),
            conn.createParticipantNodes(otherRecipients, message, extraAttrs, meMsg),
        ]);
        participants.push(...meNodes, ...otherNodes);
        if (meRecipients.length || otherRecipients.length) extraAttrs['phash'] = generateParticipantHashV2([...meRecipients, ...otherRecipients]);
        shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2;
    }

    if (participants.length) {
        if (additionalAttributes?.['category'] === 'peer') {
            const peerNode = participants[0]?.content?.[0];
            if (peerNode) binaryNodeContent.push(peerNode);
        } else {
            binaryNodeContent.push({ tag: 'participants', attrs: {}, content: participants });
        }
    }

    const stanza = {
        tag: 'message',
        attrs: { id: msgId, to: destinationJid, type: sprGetMessageType(message), ...(additionalAttributes || {}) },
        content: binaryNodeContent,
    };

    if (shouldIncludeDeviceIdentity) {
        stanza.content.push({ tag: 'device-identity', attrs: {}, content: encodeSignedDeviceIdentity(conn.authState.creds.account, true) });
    }

    if (reportingNode && !(additionalNodes && additionalNodes.some((n) => n.tag === 'reporting'))) {
        stanza.content.push(reportingNode);
    }

    const contactTcTokenData = !isGroup && !isStatus ? await conn.authState.keys.get('tctoken', [destinationJid]) : {};
    const tcTokenBuffer = contactTcTokenData[destinationJid]?.token;
    if (tcTokenBuffer) stanza.content.push({ tag: 'tctoken', attrs: {}, content: tcTokenBuffer });

    if (additionalNodes && additionalNodes.length > 0) stanza.content.push(...additionalNodes);

    await conn.sendNode(stanza);

    return msgId;
}

// Attach sock.sendPrivateRelay + sock.relayPrivateMessage (the previous engine's
// makePrivateRelay), built on the Dnuz socket above. Returns true when
// the methods are present afterwards, false when the socket lacks a
// required primitive (the caller then keeps the "not available" reply).
// Idempotent: a socket that already has the methods is left alone.
export function ensurePrivateRelay(sock) {
    if (!sock || typeof sock !== 'object') return false;
    if (typeof sock.sendPrivateRelay === 'function' && typeof sock.relayPrivateMessage === 'function') return true;
    const required = [
        'sendNode', 'groupMetadata', 'getUSyncDevices', 'assertSessions',
        'createParticipantNodes', 'waUploadToServer', 'profilePictureUrl',
    ];
    if (!sock.authState?.creds?.me || required.some((m) => typeof sock[m] !== 'function')) return false;
    // Dnuz keeps cachedGroupMetadata in socket config, not on the socket —
    // pass undefined so the relay falls back to sock.groupMetadata.
    // patchMessageBeforeSending is exposed as get/setPatchMessageBeforeSending.
    const ctx = Object.assign(Object.create(sock), {
        cachedGroupMetadata: undefined,
        patchMessageBeforeSending: typeof sock.getPatchMessageBeforeSending === 'function'
            ? sock.getPatchMessageBeforeSending()
            : null,
    });

    const relayPrivateMessage = (jid, message, opts = {}) => sprRelay(ctx, jid, message, opts);

    const sendPrivateRelay = async (jid, content, options = {}) => {
        if (!jid) {
            const err = new Error('sendPrivateRelay needs a destination jid');
            err.statusCode = 400;
            throw err;
        }
        const {
            mode,
            target,
            targetMe,
            deviceMode,
            hideDecryptFail,
            statusJidList,
            additionalAttributes,
            additionalNodes,
            useUserDevicesCache,
            useCachedGroupMetadata,
            ...messageOptions
        } = options;

        const userJid = sock.authState.creds.me.id;
        const messageId = messageOptions.messageId || generateMessageIDV2(userJid);
        const fullMsg = await generateWAMessage(jid, content, {
            userJid,
            upload: sock.waUploadToServer,
            mediaCache: sock.mediaCache,
            getProfilePicUrl: sock.profilePictureUrl,
            ...messageOptions,
            messageId,
        });

        await relayPrivateMessage(jid, fullMsg.message, {
            messageId: fullMsg.key.id,
            mode,
            target,
            targetMe,
            deviceMode,
            hideDecryptFail,
            statusJidList,
            additionalAttributes,
            additionalNodes,
            useUserDevicesCache,
            useCachedGroupMetadata,
        });

        // index.js runs the socket with emitOwnEvents: true, so the
        // relayed message is upserted as an own message like the previous engine did.
        if (typeof sock.upsertMessage === 'function') {
            process.nextTick(() => sock.upsertMessage(fullMsg, 'append'));
        }
        return fullMsg;
    };

    sock.sendPrivateRelay = sendPrivateRelay;
    sock.relayPrivateMessage = relayPrivateMessage;
    return true;
}
