// Shared tap/command text extractor — moved verbatim from index.js
// (batch 9) so the tap-replay test can import the real function instead
// of a copy. It normalises every reply type to the command text it
// carries:
//   - plain text / captions
//   - legacy buttonsResponseMessage.selectedButtonId
//   - templateButtonReplyMessage.selectedId
//   - classic list listResponseMessage.singleSelectReply.selectedRowId
//   - native-flow interactiveResponseMessage.nativeFlowResponseMessage:
//     the client echoes the tapped row/button's `id` in paramsJson
//     (Dnuz's own extractFastText reads exactly params.id) — so a
//     single_select row tap yields the row's `id`, and a quick-reply
//     tap yields its `id`. Other paramsJson spellings are accepted as
//     fallbacks (selected_row_id, rowId, ...).
import { unwrapMessage } from './unwrap.js';

export function extractCommandText(message) {
    const current = unwrapMessage(message);
    return current.conversation ||
        current.extendedTextMessage?.text ||
        current.imageMessage?.caption ||
        current.videoMessage?.caption ||
        current.documentMessage?.caption ||
        current.buttonsResponseMessage?.selectedButtonId ||
        current.templateButtonReplyMessage?.selectedId ||
        current.listResponseMessage?.singleSelectReply?.selectedRowId ||
        (() => {
            const native = current.interactiveResponseMessage?.nativeFlowResponseMessage;
            const raw = native?.paramsJson;
            if (!raw) return native?.selectedRowId || native?.selectedId || native?.id || '';
            try {
                const parsed = JSON.parse(raw);
                return parsed.id || parsed.selectedId || parsed.row_id || parsed.rowId ||
                    parsed.selected_row_id || parsed.selectedRowId || parsed.button_id ||
                    parsed.buttonId || parsed.selection_id || parsed.selectionId || '';
            } catch { return ''; }
        })() ||
        '';
}
