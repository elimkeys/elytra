#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const USER_AGENT = "ElimkeysReleaseBot (https://github.com/elimkeys/elytra, 1.0)";
const UPDATE_SITE_URL = "https://update.elimkeys.com";
const EMBED_COLOR = 0x5865f2;
const MAX_TITLE_LEN = 256;
const MAX_DESCRIPTION_LEN = 3800;

export function truncate(text, maxLen, suffix = "…") {
  if (!text || text.length <= maxLen) {
    return text ?? "";
  }
  const cutoff = Math.max(0, maxLen - suffix.length);
  return `${text.slice(0, cutoff).trimEnd()}${suffix}`;
}

export function formatReleaseTitle(release) {
  const rawTitle = (release.name?.trim() || release.tag_name || "Release").trim();
  const fwMatch = rawTitle.match(/^(?:elytra[-_\s]+)?firmware[-_\s]+v?(.+)$/i);
  if (fwMatch) {
    return truncate(`🚀 Elytra Firmware v${fwMatch[1]}`, MAX_TITLE_LEN);
  }
  const verMatch = rawTitle.match(/^v?(\d+\.\d+.*)$/i);
  if (verMatch) {
    return truncate(`🚀 Elytra Firmware v${verMatch[1]}`, MAX_TITLE_LEN);
  }
  return truncate(rawTitle.startsWith("🚀") ? rawTitle : `🚀 ${rawTitle}`, MAX_TITLE_LEN);
}

export function cleanReleaseBody(body) {
  let cleaned = (body || "").replace(/\r\n/g, "\n").trim();
  // Remove redundant leading version heading (e.g. "## V1.6" or "# Firmware-V1.6")
  cleaned = cleaned.replace(
    /^#{1,6}\s+(?:(?:elytra[-_\s]+)?(?:firmware[-_\s]+)?)?v?\d+\.\d+[^\n]*\n*/i,
    "",
  );
  // Remove "Download ... below 👇" lines
  cleaned = cleaned.replace(/^\s*Download\s+[^\n]*\bbelow\b[^\n]*$/gim, "");
  // Normalize excessive blank lines
  cleaned = cleaned.replace(/\n{3,}/g, "\n\n").trim();
  return cleaned;
}

export function buildReleasePayload(release, repository) {
  const repo = repository || "elimkeys/elytra";
  const tagName = release.tag_name || "unknown";
  const releaseUrl = release.html_url || `https://github.com/${repo}/releases/tag/${encodeURIComponent(tagName)}`;

  const updateLine = `We recommend updating to the latest firmware for the best performance. You can now easily update the firmware at **[update.elimkeys.com](${UPDATE_SITE_URL})** — feedback is always welcome!`;
  const cleanedBody = cleanReleaseBody(release.body);
  const truncationSuffix = `\n\n… [Read full release notes](${releaseUrl})`;
  const maxBodyLen = MAX_DESCRIPTION_LEN - updateLine.length - 2;

  const bodyPart = cleanedBody
    ? truncate(cleanedBody, maxBodyLen, truncationSuffix)
    : "A new firmware release is now available.";

  const description = `${bodyPart}\n\n${updateLine}`;

  const embed = {
    title: formatReleaseTitle(release),
    url: releaseUrl,
    description,
    color: EMBED_COLOR,
    footer: {
      text: truncate(`${repo} • ${tagName}`, 2048),
    },
    timestamp: release.published_at || new Date().toISOString(),
  };

  return {
    allowed_mentions: { parse: [] },
    embeds: [embed],
  };
}

async function fetchReleaseFromGitHub({ repository, tag, githubToken, fetchImpl = fetch }) {
  const endpoint = tag
    ? `https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`
    : `https://api.github.com/repos/${repository}/releases/latest`;

  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": USER_AGENT,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }

  const response = await fetchImpl(endpoint, { headers });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Failed to fetch release from GitHub (${response.status}): ${body}`);
  }
  return response.json();
}

export async function postDiscordMessage({ channelId, botToken, payload, fetchImpl = fetch }) {
  const response = await fetchImpl(`${DISCORD_API_BASE}/channels/${channelId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bot ${botToken}`,
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Discord API returned HTTP ${response.status}: ${body}`);
  }

  return response.json();
}

export async function crosspostDiscordMessage({ channelId, messageId, botToken, fetchImpl = fetch }) {
  const response = await fetchImpl(
    `${DISCORD_API_BASE}/channels/${channelId}/messages/${messageId}/crosspost`,
    {
      method: "POST",
      headers: {
        Authorization: `Bot ${botToken}`,
        "User-Agent": USER_AGENT,
      },
    },
  );

  if (!response.ok) {
    const body = await response.text();
    return { ok: false, status: response.status, body };
  }

  return { ok: true, status: response.status, data: await response.json() };
}

export async function main(env = process.env, fetchImpl = fetch) {
  const eventName = env.GITHUB_EVENT_NAME || "";
  const repository = env.GITHUB_REPOSITORY || "elimkeys/elytra";
  const dryRun = env.DRY_RUN === "true";
  const autoPublish = env.AUTO_PUBLISH !== "false";

  let release;
  if (eventName === "release") {
    if (!env.GITHUB_EVENT_PATH) {
      throw new Error("GITHUB_EVENT_PATH is not set.");
    }
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    release = event.release;
    if (!release) {
      throw new Error("No release object found in GitHub event payload.");
    }
    if (release.draft || release.prerelease) {
      console.log(`Skipping announcement for ${release.tag_name} (draft=${Boolean(release.draft)}, prerelease=${Boolean(release.prerelease)}).`);
      return { skipped: true };
    }
  } else {
    release = await fetchReleaseFromGitHub({
      repository,
      tag: env.RELEASE_TAG?.trim() || "",
      githubToken: env.GITHUB_TOKEN || "",
      fetchImpl,
    });
  }

  const payload = buildReleasePayload(release, repository);

  if (dryRun) {
    console.log("Dry run enabled — Discord payload:");
    console.log(JSON.stringify(payload, null, 2));
    return { dryRun: true, payload };
  }

  const botToken = env.DISCORD_BOT_TOKEN?.trim();
  const channelId = env.DISCORD_CHANNEL_ID?.trim();

  if (!botToken) {
    throw new Error("DISCORD_BOT_TOKEN secret is not configured.");
  }
  if (!channelId) {
    throw new Error("DISCORD_CHANNEL_ID secret is not configured.");
  }
  if (!/^\d{17,20}$/.test(channelId)) {
    throw new Error(`DISCORD_CHANNEL_ID does not look like a valid Discord channel ID (got length ${channelId.length}).`);
  }

  const message = await postDiscordMessage({ channelId, botToken, payload, fetchImpl });
  console.log(`Posted Discord release announcement for ${release.tag_name} (message ID: ${message.id}).`);

  let crossposted = false;
  if (autoPublish && message?.id) {
    const result = await crosspostDiscordMessage({
      channelId,
      messageId: message.id,
      botToken,
      fetchImpl,
    });
    if (result.ok) {
      crossposted = true;
      console.log(`Auto-published (crossposted) announcement message ${message.id}.`);
    } else {
      console.warn(
        `::warning::Announcement posted (message ID ${message.id}), but auto-publish failed (HTTP ${result.status}): ${result.body}. Ensure the channel is a Discord Announcement channel and the bot has permission.`,
      );
    }
  }

  return { messageId: message.id, crossposted };
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
