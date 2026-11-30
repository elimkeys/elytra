#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const USER_AGENT = "ElimkeysReleaseBot (https://github.com/elimkeys/elytra, 1.0)";
const EMBED_COLOR = 0x5865f2;
const MAX_TITLE_LEN = 256;
const MAX_DESCRIPTION_LEN = 3000;
const MAX_FIELD_VALUE_LEN = 1024;

export function truncate(text, maxLen, suffix = "…") {
  if (!text || text.length <= maxLen) {
    return text ?? "";
  }
  const cutoff = Math.max(0, maxLen - suffix.length);
  return `${text.slice(0, cutoff).trimEnd()}${suffix}`;
}

export function formatBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return "";
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatAssetsField(assets, releaseUrl) {
  if (!Array.isArray(assets) || assets.length === 0) {
    return null;
  }

  const lines = [];
  let length = 0;

  for (let i = 0; i < assets.length; i += 1) {
    const asset = assets[i];
    if (!asset?.name || !asset?.browser_download_url) continue;

    const sizeLabel = formatBytes(asset.size);
    const line = sizeLabel
      ? `• [${asset.name}](${asset.browser_download_url}) (${sizeLabel})`
      : `• [${asset.name}](${asset.browser_download_url})`;

    const remaining = assets.length - i;
    const moreNotice = `\n• …and ${remaining} more on the [release page](${releaseUrl})`;
    const projected = length + (lines.length > 0 ? 1 : 0) + line.length;

    if (projected + (remaining > 1 ? moreNotice.length : 0) > MAX_FIELD_VALUE_LEN) {
      if (lines.length === 0) {
        return truncate(`[Download assets on GitHub](${releaseUrl})`, MAX_FIELD_VALUE_LEN);
      }
      lines.push(`• …and ${remaining} more on the [release page](${releaseUrl})`);
      break;
    }

    lines.push(line);
    length = projected;
  }

  return lines.length > 0 ? lines.join("\n") : null;
}

export function buildReleasePayload(release, repository) {
  const repo = repository || "elimkeys/elytra";
  const tagName = release.tag_name || "unknown";
  const rawTitle = release.name?.trim() ? release.name.trim() : tagName;
  const releaseUrl = release.html_url || `https://github.com/${repo}/releases/tag/${encodeURIComponent(tagName)}`;

  const rawBody = (release.body || "").replace(/\r\n/g, "\n").trim();
  const suffix = `\n\n… [Read full release notes](${releaseUrl})`;
  const description = rawBody
    ? truncate(rawBody, MAX_DESCRIPTION_LEN, suffix)
    : "A new release is now available.";

  const fields = [];
  const downloadsValue = formatAssetsField(release.assets, releaseUrl);
  if (downloadsValue) {
    fields.push({
      name: "Downloads",
      value: downloadsValue,
      inline: false,
    });
  }

  const guideUrl = `https://github.com/${repo}/blob/main/README.md#firmware-update`;
  fields.push({
    name: "Links",
    value: `[View Release on GitHub](${releaseUrl}) • [Firmware Update Guide](${guideUrl})`,
    inline: false,
  });

  const embed = {
    title: truncate(`🚀 ${rawTitle}`, MAX_TITLE_LEN),
    url: releaseUrl,
    description,
    color: EMBED_COLOR,
    fields,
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
