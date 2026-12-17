import { sendReply } from '../lib/reply.js';
// .event — send a WhatsApp event message (shows as an event card with
// Going / Maybe / Can't go responses).
//   .event <name> | <desc> | <YYYY-MM-DD HH:mm> [| <location>]
// The date/time is read as Asia/Colombo (the user's timezone). The event
// runs 1 hour unless an end time is given as a 4th field in the same
// YYYY-MM-DD HH:mm shape. A text location is appended to the description;
// a "lat,lng" location is attached as a real map pin.
function parseDateTime(value) {
    const match = String(value || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/);
    if (!match) return null;
    const [, year, month, day, hour, minute] = match;
    const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:00+05:30`);
    return Number.isNaN(date.getTime()) ? null : date;
}

function parseLocation(value) {
    const raw = String(value || '').trim();
    if (!raw) return { location: undefined, extraText: '' };
    const latLng = raw.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (latLng) {
        return {
            location: {
                degreesLatitude: Number(latLng[1]),
                degreesLongitude: Number(latLng[2]),
                name: 'Event location',
            },
            extraText: '',
        };
    }
    return { location: undefined, extraText: '\n\n📍 Location: ' + raw };
}

export default {
    name: 'event',
    aliases: ['createevent'],
    desc: 'Send an event card (.event name | desc | YYYY-MM-DD HH:mm [| location])',
    category: 'group',
    ownerOnly: false,
    reactEmojis: ['📅', '✨'],

    async run({ sock, jid, m, text = '', reply, prefix }) {
        const parts = String(text || '').split('|').map(s => s.trim());
        const [name, description = '', startRaw, fourth = '', fifth = ''] = parts;
        if (!name || !startRaw) {
            return reply('❌ Usage: ' + prefix + 'event <name> | <desc> | <YYYY-MM-DD HH:mm> [| <location>]\nExample: ' + prefix + 'event Movie Night | Horror marathon | 2026-12-20 21:00 | Colombo');
        }
        const startDate = parseDateTime(startRaw);
        if (!startDate) {
            return reply('❌ Date must look like YYYY-MM-DD HH:mm (Asia/Colombo).\nExample: 2026-12-20 21:00');
        }
        if (startDate.getTime() < Date.now() - 60000) {
            return reply('❌ That time is in the past. Give a future date/time.');
        }
        // 4th field is either an end time or a location; 5th field, if
        // present, is the location.
        let endDate = new Date(startDate.getTime() + 60 * 60 * 1000);
        let locationRaw = '';
        if (fourth) {
            const maybeEnd = parseDateTime(fourth);
            if (maybeEnd) endDate = maybeEnd;
            else locationRaw = fourth;
        }
        if (fifth) locationRaw = fifth;
        const { location, extraText } = parseLocation(locationRaw);
        try {
            await sendReply(sock, jid, {
                event: {
                    name: name.slice(0, 100),
                    description: String(description).slice(0, 1000) + extraText,
                    startDate,
                    endDate,
                    location,
                },
            }, m);
        } catch (error) {
            return reply('❌ Event send failed: ' + (error?.message || 'Unknown error'));
        }
    },
};
