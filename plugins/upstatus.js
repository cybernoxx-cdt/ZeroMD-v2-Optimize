/**
 * Zero MD — WhatsApp Status Uploader
 * Command: .upstatus <direct-media-URL> | <caption>
 *
 * Supports JPG, JPEG, PNG, WEBP and MP4.
 * Uses the Dnuz Baileys sendStatus() API.
 *
 * Note: WhatsApp may still apply its own media compression. This plugin
 * does not resize or recompress the source media and does not invent an
 * undocumented "HD quality" option.
 */

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const VIDEO_EXTENSIONS = new Set([".mp4"]);
const MAX_URL_LENGTH = 4096;

function parseMediaUrl(value) {
  if (!value || value.length > MAX_URL_LENGTH) return null;

  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const pathname = url.pathname.toLowerCase();
  const dot = pathname.lastIndexOf(".");
  if (dot < 0) return null;

  const extension = pathname.slice(dot);
  if (IMAGE_EXTENSIONS.has(extension)) return { url: url.href, type: "image" };
  if (VIDEO_EXTENSIONS.has(extension)) return { url: url.href, type: "video" };
  return null;
}

function splitInput(input) {
  const separator = input.indexOf("|");
  if (separator === -1) return { mediaUrl: input.trim(), caption: "" };

  return {
    mediaUrl: input.slice(0, separator).trim(),
    caption: input.slice(separator + 1).trim().slice(0, 500),
  };
}

export default {
  name: "upstatus",
  aliases: ["ups", "statusup"],
  desc: "Upload an image or video URL to WhatsApp Status",
  ownerOnly: true,

  async run(ctx) {
    const { sock, reply } = ctx;
    const input = String(ctx.text || (ctx.args || []).join(" ") || "").trim();

    if (!input) {
      return reply(
        "📤 *WHATSAPP STATUS UPLOADER*\n\n" +
        "Usage:\n.upstatus MEDIA_URL | Caption\n\n" +
        "Supported formats: JPG, JPEG, PNG, WEBP, MP4\n\n" +
        "Example:\n.upstatus https://example.com/photo.jpg | Good morning 🌞"
      );
    }

    if (!sock || typeof sock.sendStatus !== "function") {
      return reply(
        "❌ This Baileys connection does not expose sendStatus(). " +
        "Please check that the bot is running with the configured @dnuzi/baileys version."
      );
    }

    const { mediaUrl, caption } = splitInput(input);
    const media = parseMediaUrl(mediaUrl);

    if (!media) {
      return reply(
        "❌ Invalid media URL or unsupported format.\n" +
        "Use a direct HTTP(S) link ending in .jpg, .jpeg, .png, .webp or .mp4."
      );
    }

    try {
      await reply("⏳ *Uploading WhatsApp Status…*");

      const payload = media.type === "image"
        ? { image: { url: media.url }, ...(caption ? { caption } : {}) }
        : { video: { url: media.url }, ...(caption ? { caption } : {}) };

      await sock.sendStatus(payload);

      return reply(
        "✅ *WhatsApp Status submitted successfully*\n\n" +
        "• Type: " + (media.type === "image" ? "Image" : "Video") + "\n" +
        "• Caption: " + (caption || "None") + "\n" +
        "• Source media was not resized or recompressed by this plugin.\n\n" +
        "Note: WhatsApp may apply its own compression."
      );
    } catch (error) {
      console.error("[UPSTATUS]", error);
      return reply(
        "❌ *Status upload failed*\n" +
        String(error?.message || error || "Unknown error").slice(0, 500)
      );
    }
  },
};
