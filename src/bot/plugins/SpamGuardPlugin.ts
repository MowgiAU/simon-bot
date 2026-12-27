import {
    Client,
    Message,
    PartialMessage,
    GuildMember,
    TextChannel,
    EmbedBuilder,
    Colors,
    PermissionFlagsBits,
    PermissionResolvable,
    ButtonBuilder,
    ButtonStyle,
    ActionRowBuilder,
    ButtonInteraction,
} from 'discord.js';
import { IPlugin, IPluginContext, IPluginRegistry } from '../types/plugin';
import { z } from 'zod';
import { PrismaClient } from '@prisma/client';
import axios from 'axios';
import sharp from 'sharp';
import { R2Storage } from '../../services/R2Storage';

// ─── Perceptual Hash ─────────────────────────────────────────────────────────
// Difference hash (dHash) — 8x8 grid, 64 bits, stored as 16 hex chars.
// Two images with the same visual content will produce a near-identical hash
// even when re-uploaded with a new URL.

async function computeDHash(imageBuffer: Buffer): Promise<string> {
    // Resize to 9x8 grayscale, compute difference hash
    const raw = await sharp(imageBuffer)
        .resize(9, 8, { fit: 'fill' })
        .grayscale()
        .raw()
        .toBuffer();

    let bits = '';
    for (let row = 0; row < 8; row++) {
        for (let col = 0; col < 8; col++) {
            const left = raw[row * 9 + col];
            const right = raw[row * 9 + col + 1];
            bits += left < right ? '1' : '0';
        }
    }

    // Convert 64-bit string to 16-char hex
    let hex = '';
    for (let i = 0; i < 64; i += 4) {
        hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    }
    return hex;
}

function hammingDistance(a: string, b: string): number {
    if (a.length !== b.length) return Infinity;
    let dist = 0;
    for (let i = 0; i < a.length; i++) {
        const bitsA = parseInt(a[i], 16).toString(2).padStart(4, '0');
        const bitsB = parseInt(b[i], 16).toString(2).padStart(4, '0');
        for (let j = 0; j < 4; j++) {
            if (bitsA[j] !== bitsB[j]) dist++;
        }
    }
    return dist;
}

// ─── Text normalisation ──────────────────────────────────────────────────────
// Spam that used to be caught by a literal blocklist comes back dressed up:
// homoglyphs (Cyrillic/Greek lookalikes), zero-width joiners, fullwidth and
// mathematical-bold unicode, and letters spaced out ("d i s c o r d . g g").
// Folding all of that to a plain ASCII skeleton means one blocklist entry keeps
// working instead of decaying as spammers rotate obfuscations.

const CONFUSABLES: Record<string, string> = {
    // Cyrillic
    'а': 'a', 'в': 'b', 'с': 'c', 'е': 'e', 'н': 'h', 'к': 'k', 'м': 'm',
    'о': 'o', 'р': 'p', 'т': 't', 'х': 'x', 'у': 'y', 'і': 'i', 'ј': 'j',
    'ѕ': 's', 'ԁ': 'd', 'ց': 'g', 'ո': 'n', 'ս': 'u', 'ա': 'w',
    'г': 'r', 'ԛ': 'q', 'ӏ': 'l', 'ѡ': 'w', 'ԝ': 'w', 'ѵ': 'v', 'ь': 'b', 'ғ': 'f',
    // Latin-extended and IPA lookalikes
    'ƒ': 'f', 'ɡ': 'g', 'ɑ': 'a', 'ı': 'i', 'ɩ': 'i', 'ʀ': 'r', 'ʏ': 'y', 'ᴇ': 'e',
    'ⅼ': 'l', 'ⅰ': 'i', 'ʃ': 's', 'ʋ': 'v', 'ɴ': 'n', 'ʍ': 'w', 'ɐ': 'a', 'ɔ': 'o',
    // Greek
    'α': 'a', 'β': 'b', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o',
    'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'γ': 'y', 'ζ': 'z', 'η': 'n',
    // Common leetspeak / symbol swaps
    '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's',
};

function foldConfusables(input: string): string {
    let out = '';
    for (const ch of input) {
        out += CONFUSABLES[ch] ?? ch;
    }
    return out;
}

/**
 * Fold text to a comparison skeleton: unicode-normalised, accent- and
 * zero-width-stripped, homoglyph-folded, lowercased, with every non-alphanumeric
 * character removed so "d i s c o r d . g g" and "𝐝𝐢𝐬𝐜𝐨𝐫𝐝.𝐠𝐠" both become
 * "discordgg".
 */
function normalizeText(input: string): string {
    return foldConfusables(
        input
            .normalize('NFKD')
            .replace(/[\u0300-\u036f]/g, '')              // combining accents
            .replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, '') // zero-width / soft hyphen
            .toLowerCase(),
    ).replace(/[^a-z0-9]/g, '');
}

/** Everything in a message worth scanning for blocked text, not just .content. */
function messageHaystack(message: Message): string {
    const parts: string[] = [message.content || ''];
    for (const embed of message.embeds) {
        if (embed.title) parts.push(embed.title);
        if (embed.description) parts.push(embed.description);
        if (embed.url) parts.push(embed.url);
        if (embed.footer?.text) parts.push(embed.footer.text);
        if (embed.author?.name) parts.push(embed.author.name);
        for (const f of embed.fields || []) {
            parts.push(f.name);
            parts.push(f.value);
        }
    }
    for (const att of message.attachments.values()) {
        if (att.name) parts.push(att.name);
    }
    return parts.filter(Boolean).join('\n');
}

// Threshold: <= 10 bits different = same image (tolerates minor compression artifacts)
const HASH_MATCH_THRESHOLD = 10;

// How long a repeat offender's alert thread stays "active" — a new trigger from the same
// user within this window replies into the existing thread instead of posting a fresh alert.
const ALERT_THREAD_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

// ─── In-memory rate tracking ─────────────────────────────────────────────────

interface RecentMessage {
    channelId: string;
    textKey: string;
    textAt: number;
    attachmentIds: string[];
    attachmentAt: number | undefined;
}

type UserActivity = Map<string, RecentMessage>;

// ─── Plugin ──────────────────────────────────────────────────────────────────

export class SpamGuardPlugin implements IPlugin {
    readonly id = 'spam-guard';
    readonly name = 'Spam Guard';
    readonly version = '1.0.0';
    readonly description = 'Stops hijacked-account spam: behavioral tripwire + perceptual image hash blocklist';
    readonly author = 'Fuji Studio';
    readonly defaultEnabled = true;

    readonly requiredPermissions: PermissionResolvable[] = [
        PermissionFlagsBits.ModerateMembers,
        PermissionFlagsBits.BanMembers,
        PermissionFlagsBits.ManageMessages,
    ];

    readonly commands: string[] = [];
    readonly events = ['messageCreate', 'messageUpdate', 'interactionCreate'];
    readonly dashboardSections = ['spam-guard'];

    readonly configSchema = z.object({
        enabled: z.boolean().default(true),
    });

    private client!: Client;
    private db!: PrismaClient;
    private logger: any;
    private plugins!: IPluginRegistry;
    private logAction!: IPluginContext['logAction'];

    // Per-guild, per-user activity tracker (cleared every hour to prevent memory leak)
    private activity: Map<string, Map<string, UserActivity>> = new Map();
    private cleanupInterval?: NodeJS.Timeout;

    // Per "guildId:userId" active alert thread, so repeat triggers consolidate into one
    // thread instead of spamming the alert channel with a new message every time.
    private activeAlertThreads: Map<string, { alertMessageId: string; threadId: string; channelId: string; lastAt: number }> = new Map();

    // Per-guild hash cache to avoid DB round-trip on every message
    private hashCache: Map<string, { hashes: string[]; loadedAt: number }> = new Map();
    private readonly HASH_CACHE_TTL = 60 * 1000; // 60s — API runs in a separate process, so TTL is the only way a new hash reaches the bot

    // Per-guild phrase blocklist cache
    private phraseCache: Map<string, {
        phrases: { phrase: string; isRegex: boolean; caseSensitive: boolean; folded: string; compiled?: RegExp }[];
        loadedAt: number;
    }> = new Map();
    private readonly PHRASE_CACHE_TTL = 60 * 1000; // 60s — see HASH_CACHE_TTL

    // Settings are read on every message in the guild; cache briefly to avoid a
    // DB round-trip per message.
    private settingsCache: Map<string, { settings: any; loadedAt: number }> = new Map();
    private readonly SETTINGS_CACHE_TTL = 30 * 1000;

    async initialize(context: IPluginContext): Promise<void> {
        this.client = context.client;
        this.db = context.db;
        this.logger = context.logger;
        this.plugins = context.plugins;
        this.logAction = context.logAction;

        // Clean stale activity entries hourly
        this.cleanupInterval = setInterval(() => {
            const cutoff = Date.now() - 60 * 60 * 1000;
            for (const [guildId, users] of this.activity) {
                for (const [userId, posts] of users) {
                    for (const [messageId, post] of posts) {
                        if (post.textAt < cutoff && (post.attachmentAt ?? 0) < cutoff) posts.delete(messageId);
                    }
                    if (posts.size === 0) users.delete(userId);
                }
                if (users.size === 0) this.activity.delete(guildId);
            }
            for (const [key, entry] of this.activeAlertThreads) {
                if (Date.now() - entry.lastAt > ALERT_THREAD_TTL_MS) this.activeAlertThreads.delete(key);
            }
        }, 60 * 60 * 1000);

        this.logger.info('[SpamGuard] Plugin initialized');
    }

    async shutdown(): Promise<void> {
        if (this.cleanupInterval) clearInterval(this.cleanupInterval);
    }

    onMessageCreate(message: Message): Promise<void> {
        return this.scanMessage(message);
    }

    onMessageUpdate(previous: Message | PartialMessage, message: Message): Promise<void> {
        return this.scanMessage(message, previous);
    }

    private async scanMessage(message: Message, previous?: Message | PartialMessage): Promise<void> {
        if (!message.guild || message.author.bot) return;

        const guildId = message.guild.id;

        // Load settings
        const settings = await this.getSettings(guildId);
        if (!settings?.enabled) return;

        // REST-fetched edits may need a separate member lookup for exemptions.
        const member = message.member
            ?? await message.guild.members.fetch(message.author.id).catch(() => null);
        if (!member) return;
        if (settings.exemptRoles.some((r: string) => member.roles.cache.has(r))) return;
        // Always exempt admins
        if (member.permissions.has(PermissionFlagsBits.Administrator)) return;

        // ── Layer 0: Blocked phrase / full-message check ──────────────────────
        // Runs on every message (not just attachment messages) so admins can
        // block raw text spam like "Server nuked by team X .gg/x".
        const haystack = messageHaystack(message);
        if (haystack.trim().length > 0) {
            const matched = await this.checkBlockedPhrases(message, member, settings, haystack);
            if (matched) return;
        }

        // ── Layer 1: Behavioral tripwire ──────────────────────────────────────
        if (await this.checkBehavior(message, member, settings, haystack, previous)) return;

        // ── Layer 2: Perceptual hash check ────────────────────────────────────
        if (message.attachments.size > 0) {
            await this.checkImageHashes(message, member, settings);
        }
    }

    // ─── Button Interaction Handler ───────────────────────────────────────────

    private async disableAlertButtons(interaction: any, resolvedLabel: string): Promise<void> {
        const disabledRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId('SPAMGUARD_RESOLVED_KICK').setLabel(resolvedLabel).setStyle(ButtonStyle.Secondary).setDisabled(true),
        );
        await interaction.message.edit({ components: [disabledRow] }).catch(() => {});
    }

    async onInteractionCreate(interaction: ButtonInteraction | any): Promise<void> {
        if (!interaction.isButton()) return;

        if (interaction.customId.startsWith('SPAMGUARD_KICK_')) {
            await this.handleKickButton(interaction);
        } else if (interaction.customId.startsWith('SPAMGUARD_UNDO_')) {
            await this.handleUndoButton(interaction);
        }
    }

    private async handleKickButton(interaction: any): Promise<void> {
        const parts = interaction.customId.split('_'); // ['SPAMGUARD', 'KICK', userId, guildId]
        const userId = parts[2];
        const guildId = parts[3];

        if (!userId || !guildId) return;

        await interaction.deferReply({ ephemeral: true });

        const REASON = 'Compromised Account - Spam Detected';

        try {
            const moderationPlugin = this.plugins.get('moderation') as any;
            if (moderationPlugin?.kickAndLog) {
                await moderationPlugin.kickAndLog(guildId, userId, interaction.user.id, REASON);
            } else {
                // Fallback: kick directly without full modlog if ModerationPlugin unavailable
                const guild = this.client.guilds.cache.get(guildId);
                const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
                if (member?.kickable) {
                    await member.kick(`[SpamGuard] ${REASON}`);
                }
            }

            await this.disableAlertButtons(interaction, `Kicked by ${interaction.user.username}`);
            await interaction.editReply({ content: `✅ <@${userId}> has been kicked. Reason: **${REASON}**\nA moderation case has been opened.`, allowedMentions: { users: [userId] } });
        } catch (err) {
            this.logger.error('[SpamGuard] Failed to kick via button', err);
            await interaction.editReply({ content: '❌ Failed to kick the user. They may have already left, or the bot lacks permission.' });
        }
    }

    // "Not Spam — Undo": reverses whatever action was taken (removes timeout / unbans —
    // a kick can't be undone since the member already left) and, if the trigger was a
    // known-hash match, removes that hash from the blocklist since it's now proven to
    // false-positive on legitimate content.
    private async handleUndoButton(interaction: any): Promise<void> {
        const incidentId = interaction.customId.replace('SPAMGUARD_UNDO_', '');
        if (!incidentId || incidentId === 'none') {
            await interaction.reply({ content: '❌ This alert has no linked incident to undo.', flags: 64 });
            return;
        }

        await interaction.deferReply({ ephemeral: true });

        try {
            const incident = await this.db.spamGuardIncident.findUnique({ where: { id: incidentId } });
            if (!incident) {
                await interaction.editReply({ content: '❌ Could not find the incident for this alert.' });
                return;
            }
            if (incident.falsePositive) {
                await interaction.editReply({ content: `ℹ️ Already marked as a false positive by <@${incident.resolvedBy}>.`, allowedMentions: { users: incident.resolvedBy ? [incident.resolvedBy] : [] } });
                return;
            }

            const guild = this.client.guilds.cache.get(incident.guildId);
            const notes: string[] = [];

            if (guild) {
                if (incident.action.startsWith('timeout')) {
                    const member = await guild.members.fetch(incident.userId).catch(() => null);
                    if (member) {
                        await member.timeout(null, 'SpamGuard: marked as false positive').catch(() => {});
                        notes.push('Timeout removed.');
                    } else {
                        notes.push('User is no longer in the server — nothing to un-timeout.');
                    }
                } else if (incident.action === 'ban') {
                    await guild.members.unban(incident.userId, 'SpamGuard: marked as false positive').catch(() => {});
                    notes.push('User unbanned.');
                } else if (incident.action === 'kick') {
                    notes.push("Kick can't be undone — the user already left. They're welcome to rejoin.");
                }
            }

            if (incident.matchedHash) {
                await this.db.spamImageHash.deleteMany({ where: { guildId: incident.guildId, hash: incident.matchedHash } });
                this.invalidateHashCache(incident.guildId);
                notes.push('The matching image hash was removed from the blocklist.');
            }

            // Undo any hashes this incident taught the blocklist, or the false positive
            // would keep blocking the same legitimate image forever.
            const unlearned = await this.db.spamImageHash.deleteMany({
                where: { guildId: incident.guildId, description: { contains: `(incident ${incidentId})` } },
            });
            if (unlearned.count > 0) {
                this.invalidateHashCache(incident.guildId);
                notes.push(`${unlearned.count} auto-learned image hash(es) removed from the blocklist.`);
            }

            await this.db.spamGuardIncident.update({
                where: { id: incidentId },
                data: { falsePositive: true, resolvedBy: interaction.user.id, resolvedAt: new Date() },
            });

            await this.disableAlertButtons(interaction, `Marked not spam by ${interaction.user.username}`);
            await interaction.editReply({ content: `✅ Marked as a false positive.${notes.length ? '\n' + notes.join(' ') : ''}` });
        } catch (err) {
            this.logger.error('[SpamGuard] Failed to process undo button', err);
            await interaction.editReply({ content: '❌ Failed to undo — check the logs.' }).catch(() => {});
        }
    }

    // ─── Blocked Phrase Check ─────────────────────────────────────────────────

    private async checkBlockedPhrases(
        message: Message,
        member: GuildMember,
        settings: any,
        haystack?: string,
    ): Promise<boolean> {
        const guildId = message.guild!.id;
        const phrases = await this.getPhraseCache(guildId);
        if (phrases.length === 0) return false;

        const content = haystack ?? messageHaystack(message);
        const contentLower = content.toLowerCase();
        // Obfuscation-resistant form, compared against the phrase folded the same way.
        const contentFolded = normalizeText(content);

        for (const entry of phrases) {
            let hit = false;
            if (entry.isRegex) {
                if (entry.compiled) {
                    try { hit = entry.compiled.test(content); } catch { hit = false; }
                }
            } else if (entry.caseSensitive) {
                hit = content.includes(entry.phrase);
            } else {
                hit = contentLower.includes(entry.phrase.toLowerCase())
                    || (entry.folded.length > 0 && contentFolded.includes(entry.folded));
            }

            if (hit) {
                this.activity.get(guildId)?.get(member.id)?.delete(message.id);
                // Increment hit count in background
                this.db.spamBlockedPhrase.updateMany({
                    where: { guildId, phrase: entry.phrase },
                    data: { hitCount: { increment: 1 } },
                }).catch((err: any) => this.logger.error('[SpamGuard] Failed to increment phrase hit count', err));

                await this.handleViolation(message, member, settings, 'blocked_phrase', [message.id]);
                return true;
            }
        }
        return false;
    }

    // ─── Behavioral Check ─────────────────────────────────────────────────────

    private async checkBehavior(
        message: Message,
        member: GuildMember,
        settings: any,
        haystack: string,
        previous?: Message | PartialMessage,
    ): Promise<boolean> {
        const now = Date.now();
        const guildId = message.guild!.id;
        const userId = member.id;

        if (!this.activity.has(guildId)) this.activity.set(guildId, new Map());
        const guildActivity = this.activity.get(guildId)!;
        if (!guildActivity.has(userId)) guildActivity.set(userId, new Map());
        const posts = guildActivity.get(userId)!;
        const tracked = posts.get(message.id);

        const attachWindowMs = settings.attachmentWindowSec * 1000;
        const channelWindowMs = settings.channelSpreadWindowSec * 1000;

        // Track each message ID once. Caption edits keep existing attachment timestamps.
        const textKey = normalizeText(haystack);
        const previousTextKey = tracked?.textKey
            ?? (previous && !previous.partial ? normalizeText(messageHaystack(previous)) : undefined);
        const textChanged = textKey !== previousTextKey;
        const attachmentIds = [...message.attachments.keys()];
        const previousAttachments = tracked ? new Set(tracked.attachmentIds) : previous?.attachments;
        const attachmentAdded = attachmentIds.some(id => !previousAttachments?.has(id));
        let attachmentAt = tracked?.attachmentAt;
        if (attachmentIds.length === 0) attachmentAt = undefined;
        else if (attachmentAdded) attachmentAt = now;

        posts.set(message.id, {
            channelId: message.channelId,
            textKey,
            textAt: textChanged ? now : tracked?.textAt ?? 0,
            attachmentIds,
            attachmentAt,
        });

        let attachCount = 0;
        const attachmentChannels = new Set<string>();
        const siblings: { channelId: string; messageId: string }[] = [];
        for (const [messageId, post] of posts) {
            const attachmentAge = post.attachmentAt === undefined ? Infinity : now - post.attachmentAt;
            const recentFloodAttachment = attachmentAge < attachWindowMs;
            const recentSpreadAttachment = attachmentAge <= channelWindowMs;
            const recentText = post.textKey.length >= 12 && now - post.textAt < channelWindowMs;
            if (recentFloodAttachment) attachCount++;
            if (recentSpreadAttachment) attachmentChannels.add(post.channelId);
            if (textChanged && recentText && post.textKey === textKey) {
                siblings.push({ channelId: post.channelId, messageId });
            }
            if (!recentText && !recentFloodAttachment && !recentSpreadAttachment) posts.delete(messageId);
        }

        let triggerType: string | null = null;
        if (attachmentAdded && attachCount >= settings.attachmentLimit) {
            triggerType = 'attachment_flood';
        } else if (attachmentAdded && attachmentChannels.size >= settings.channelSpreadLimit) {
            triggerType = 'channel_spread';
        } else if (new Set(siblings.map(post => post.channelId)).size >= settings.channelSpreadLimit) {
            // Same text in N channels — requiring the text to actually match keeps a
            // member who simply chats in several channels from tripping this.
            triggerType = 'duplicate_crosspost';
        }

        if (!triggerType) return false;

        // Every copy of this payload seen in the window, so the ones already sitting in
        // other channels get deleted too — not just the message that tripped the wire.
        const copies = triggerType === 'duplicate_crosspost' ? siblings : [];

        // Reset tracker so we don't double-trigger
        guildActivity.delete(userId);

        await this.handleViolation(
            message,
            member,
            settings,
            triggerType,
            Array.from(new Set([message.id, ...copies.map(post => post.messageId)])),
            undefined,
            copies.filter(post => post.messageId !== message.id),
        );
        return true;
    }

    // ─── Image Hash Check ─────────────────────────────────────────────────────

    private async checkImageHashes(
        message: Message,
        member: GuildMember,
        settings: any,
    ): Promise<void> {
        const guildId = message.guild!.id;
        const blockedHashes = await this.getHashCache(guildId);
        if (blockedHashes.length === 0) return;

        const imageAttachments = [...message.attachments.values()].filter(a =>
            a.contentType?.startsWith('image/'),
        );
        if (imageAttachments.length === 0) return;

        for (const attachment of imageAttachments) {
            try {
                const response = await axios.get(attachment.url, {
                    responseType: 'arraybuffer',
                    timeout: 5000,
                    maxContentLength: 8 * 1024 * 1024, // 8MB max
                });
                const buf = Buffer.from(response.data);
                const hash = await computeDHash(buf);

                for (const blocked of blockedHashes) {
                    if (hammingDistance(hash, blocked) <= HASH_MATCH_THRESHOLD) {
                        this.activity.get(guildId)?.get(member.id)?.delete(message.id);
                        // Increment hit count in background
                        this.db.spamImageHash.updateMany({
                            where: { guildId, hash: blocked },
                            data: { hitCount: { increment: 1 } },
                        }).catch((err: any) => this.logger.error('[SpamGuard] Failed to increment hash hit count', err));

                        await this.handleViolation(message, member, settings, 'known_hash', [message.id], blocked);
                        return;
                    }
                }
            } catch {
                // Ignore download / processing errors — don't block legitimate messages
            }
        }
    }

    // ─── Violation Handler ────────────────────────────────────────────────────

    private async handleViolation(
        message: Message,
        member: GuildMember,
        settings: any,
        triggerType: string,
        messageIds: string[],
        matchedHash?: string,
        siblings: { channelId: string; messageId: string }[] = [],
    ): Promise<void> {
        const guild = message.guild!;
        const guildId = guild.id;

        const triggerLabels: Record<string, string> = {
            attachment_flood: 'Attachment flood',
            channel_spread: 'Multi-channel spam',
            duplicate_crosspost: 'Same message across channels',
            known_hash: 'Known spam image',
            blocked_phrase: 'Blocked phrase / message',
        };

        let actionTaken = 'deleted_messages';

        // Grab the flagged image(s) BEFORE deleting the message — once the message is gone
        // the CDN URL stops resolving and there is no way to see what actually triggered the
        // detection after the fact (this is exactly why a past "Known spam image" incident
        // couldn't be diagnosed). Re-uploaded as fresh attachments on the alert embed below so
        // they survive independently of the original (deleted) message.
        const imageAttachments = [...message.attachments.values()].filter(a => a.contentType?.startsWith('image/'));
        const previewFiles: { name: string; attachment: Buffer }[] = [];
        // Durable copies for the audit log — the Discord alert message above can itself be
        // deleted/archived, but R2 URLs keep working independently of any Discord message.
        const imageUrls: string[] = [];
        // Buffers of the flagged images, kept so a behavioural catch can add their
        // perceptual hashes to the blocklist (see auto-learn below).
        const learnable: { buf: Buffer; url: string | null }[] = [];
        for (const [i, att] of imageAttachments.slice(0, 3).entries()) {
            try {
                const res = await axios.get(att.url, { responseType: 'arraybuffer', timeout: 5000, maxContentLength: 8 * 1024 * 1024 });
                const buf = Buffer.from(res.data);
                const ext = att.name?.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') || 'png';
                const fileName = `spam-preview-${i}.${ext}`;
                previewFiles.push({ name: fileName, attachment: buf });
                learnable.push({ buf, url: null });

                if (R2Storage.isConfigured()) {
                    try {
                        const key = R2Storage.buildKey('spam-guard', `${guildId}-${message.id}`, fileName);
                        const url = await R2Storage.uploadBuffer(key, buf, att.contentType || 'image/png');
                        imageUrls.push(url);
                        const slot = learnable[learnable.length - 1];
                        if (slot) slot.url = url;
                    } catch (err) {
                        this.logger.error('[SpamGuard] Failed to archive image to R2', err);
                    }
                }
            } catch { /* image gone or unfetchable — alert still sends without it */ }
        }

        // Delete offending messages
        try {
            if (message.deletable) await message.delete();
        } catch { /* ignore */ }

        // And the copies already posted in other channels.
        for (const sib of siblings) {
            try {
                const ch = await this.client.channels.fetch(sib.channelId).catch(() => null);
                if (ch?.isTextBased()) {
                    const old = await (ch as TextChannel).messages.fetch(sib.messageId).catch(() => null);
                    if (old?.deletable) await old.delete();
                }
            } catch { /* ignore */ }
        }

        // Take configured action
        if (settings.action !== 'delete_only') {
            try {
                if (settings.action === 'timeout') {
                    const until = new Date(Date.now() + settings.timeoutMinutes * 60 * 1000);
                    if (member.moderatable) {
                        await member.timeout(settings.timeoutMinutes * 60 * 1000, `[SpamGuard] ${triggerLabels[triggerType]}`);
                        actionTaken = `timeout_${settings.timeoutMinutes}m`;
                    }
                } else if (settings.action === 'kick') {
                    if (member.kickable) {
                        await member.kick(`[SpamGuard] ${triggerLabels[triggerType]}`);
                        actionTaken = 'kick';
                    }
                } else if (settings.action === 'ban') {
                    if (member.bannable) {
                        await guild.members.ban(member.id, {
                            reason: `[SpamGuard] ${triggerLabels[triggerType]}`,
                            deleteMessageSeconds: 60 * 60, // Delete last 1 hour of messages
                        });
                        actionTaken = 'ban';
                    }
                }
            } catch (err) {
                this.logger.error(`[SpamGuard] Failed to take action on ${member.user.tag}`, err);
            }
        }

        // Log incident — created before the alert is sent so the alert's buttons can
        // reference incident.id (the "Not Spam" undo button needs it to look up what to reverse).
        let incidentId: string | null = null;
        try {
            const incident = await this.db.spamGuardIncident.create({
                data: {
                    guildId,
                    userId: member.id,
                    username: member.user.tag,
                    triggerType,
                    action: actionTaken,
                    channelId: message.channelId,
                    messageIds,
                    details: triggerLabels[triggerType],
                    matchedHash: matchedHash || null,
                },
            });
            incidentId = incident.id;
        } catch (err) {
            this.logger.error('[SpamGuard] Failed to log incident', err);
        }

        // Auto-learn: a behavioural catch means these images were being flooded or
        // crossposted, so hash them into the blocklist. Without this the blocklist only
        // ever grows by hand and detection decays as spammers rotate artwork. The
        // description carries the incident id so "Not Spam" can undo the learning too.
        const BEHAVIOURAL = ['attachment_flood', 'channel_spread', 'duplicate_crosspost'];
        if (BEHAVIOURAL.includes(triggerType) && learnable.length > 0) {
            let learned = 0;
            for (const item of learnable) {
                try {
                    const hash = await computeDHash(item.buf);
                    await this.db.spamImageHash.upsert({
                        where: { guildId_hash: { guildId, hash } },
                        update: {},
                        create: {
                            guildId,
                            hash,
                            description: `Auto-learned from ${triggerLabels[triggerType]} by ${member.user.tag}${incidentId ? ` (incident ${incidentId})` : ''}`,
                            imageUrl: item.url,
                        },
                    });
                    learned++;
                } catch (err) {
                    this.logger.error('[SpamGuard] Failed to auto-learn image hash', err);
                }
            }
            if (learned > 0) {
                this.invalidateHashCache(guildId);
                this.logger.info(`[SpamGuard] Auto-learned ${learned} image hash(es) from ${triggerType}`);
            }
        }

        // Also record to the shared audit log (dashboard → Logs) so spam triggers show up
        // alongside every other moderation action, with the flagged image(s) attached.
        try {
            await this.logAction({
                guildId,
                actionType: 'spam_detected',
                executorId: member.id,
                targetId: message.channelId,
                details: {
                    triggerType,
                    triggerLabel: triggerLabels[triggerType] ?? triggerType,
                    action: actionTaken,
                    username: member.user.tag,
                    channelId: message.channelId,
                    messageIds,
                    imageUrls,
                },
            });
        } catch (err) {
            this.logger.error('[SpamGuard] Failed to write audit log entry', err);
        }

        // Send alert to mod channel — repeat triggers from the same user within
        // ALERT_THREAD_TTL_MS consolidate into one thread instead of a new message each time.
        if (settings.alertChannelId) {
            try {
                const alertChannel = guild.channels.cache.get(settings.alertChannelId) as TextChannel | undefined;
                if (alertChannel?.isTextBased()) {
                    const threadKey = `${guildId}:${member.id}`;
                    const existing = this.activeAlertThreads.get(threadKey);
                    const stillActive = existing && Date.now() - existing.lastAt < ALERT_THREAD_TTL_MS;

                    if (stillActive) {
                        // Reply into the existing thread instead of posting a new alert message.
                        try {
                            const thread = await this.client.channels.fetch(existing!.threadId).catch(() => null);
                            if (thread?.isTextBased()) {
                                const followUp = new EmbedBuilder()
                                    .setColor(Colors.Red)
                                    .setDescription(`🚨 **Triggered again** — ${triggerLabels[triggerType] ?? triggerType} · ${actionTaken.replace(/_/g, ' ')} · <#${message.channelId}>`)
                                    .setTimestamp();
                                if (previewFiles.length > 0) followUp.setImage(`attachment://${previewFiles[0].name}`);
                                await (thread as TextChannel).send({ embeds: [followUp], files: previewFiles });
                                existing!.lastAt = Date.now();
                                if (incidentId) {
                                    await this.db.spamGuardIncident.update({
                                        where: { id: incidentId },
                                        data: { alertMessageId: existing!.alertMessageId, alertThreadId: existing!.threadId },
                                    }).catch(() => {});
                                }
                            }
                        } catch (err) {
                            this.logger.error('[SpamGuard] Failed to post into existing alert thread', err);
                        }
                    } else {
                        const embed = new EmbedBuilder()
                            .setColor(Colors.Red)
                            .setTitle('🚨 SpamGuard — Spam Detected')
                            .addFields(
                                { name: 'User', value: `<@${member.id}> (${member.user.tag})`, inline: true },
                                { name: 'Trigger', value: triggerLabels[triggerType] ?? triggerType, inline: true },
                                { name: 'Action', value: actionTaken.replace(/_/g, ' '), inline: true },
                                { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
                            )
                            .setTimestamp()
                            .setFooter({ text: 'SpamGuard' });

                        if (previewFiles.length > 0) {
                            embed.setImage(`attachment://${previewFiles[0].name}`);
                            if (previewFiles.length > 1) {
                                embed.addFields({ name: 'Images', value: `${previewFiles.length} attached below`, inline: true });
                            }
                        }

                        const kickBtn = new ButtonBuilder()
                            .setCustomId(`SPAMGUARD_KICK_${member.id}_${guildId}`)
                            .setLabel('Kick — Compromised Account')
                            .setStyle(ButtonStyle.Danger)
                            .setEmoji('🔴');
                        const undoBtn = new ButtonBuilder()
                            .setCustomId(`SPAMGUARD_UNDO_${incidentId ?? 'none'}`)
                            .setLabel('Not Spam — Undo')
                            .setStyle(ButtonStyle.Secondary)
                            .setEmoji('✅')
                            .setDisabled(!incidentId);

                        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(kickBtn, undoBtn);
                        const sent = await alertChannel.send({ embeds: [embed], components: [row], files: previewFiles });

                        // Start a thread on this message so any repeat trigger has somewhere to go.
                        let threadId: string | null = null;
                        try {
                            const thread = await sent.startThread({
                                name: `Spam: ${member.user.username}`.slice(0, 100),
                                autoArchiveDuration: 1440,
                                reason: 'SpamGuard: consolidating repeat triggers',
                            });
                            threadId = thread.id;
                            this.activeAlertThreads.set(threadKey, { alertMessageId: sent.id, threadId: thread.id, channelId: alertChannel.id, lastAt: Date.now() });
                        } catch (err) {
                            this.logger.error('[SpamGuard] Failed to start alert thread', err);
                        }

                        if (incidentId) {
                            await this.db.spamGuardIncident.update({
                                where: { id: incidentId },
                                data: { alertMessageId: sent.id, alertThreadId: threadId },
                            }).catch(() => {});
                        }
                    }
                }
            } catch { /* ignore alert failures */ }
        }

        this.logger.info(`[SpamGuard] ${triggerType} by ${member.user.tag} in ${guildId} → ${actionTaken}`);
    }

    // ─── Helpers ──────────────────────────────────────────────────────────────

    private async getSettings(guildId: string): Promise<any> {
        const cached = this.settingsCache.get(guildId);
        if (cached && Date.now() - cached.loadedAt < this.SETTINGS_CACHE_TTL) {
            return cached.settings;
        }
        try {
            let settings = await this.db.spamGuardSettings.findUnique({ where: { guildId } });
            if (!settings) {
                await this.db.guild.upsert({
                    where: { id: guildId },
                    update: {},
                    create: { id: guildId, name: 'Unknown' },
                });
                settings = await this.db.spamGuardSettings.create({
                    data: { guildId },
                });
            }
            this.settingsCache.set(guildId, { settings, loadedAt: Date.now() });
            return settings;
        } catch {
            return null;
        }
    }

    /** Called by the API when settings change, to flush the cache. */
    invalidateSettingsCache(guildId: string): void {
        this.settingsCache.delete(guildId);
    }

    private async getHashCache(guildId: string): Promise<string[]> {
        const cached = this.hashCache.get(guildId);
        if (cached && Date.now() - cached.loadedAt < this.HASH_CACHE_TTL) {
            return cached.hashes;
        }

        try {
            const hashes = await this.db.spamImageHash.findMany({
                where: { guildId },
                select: { hash: true },
            });
            const hashList = hashes.map((h: { hash: string }) => h.hash);
            this.hashCache.set(guildId, { hashes: hashList, loadedAt: Date.now() });
            return hashList;
        } catch {
            return [];
        }
    }

    // Called by API when a new hash is added, to flush the cache
    invalidateHashCache(guildId: string): void {
        this.hashCache.delete(guildId);
    }

    private async getPhraseCache(guildId: string): Promise<
        { phrase: string; isRegex: boolean; caseSensitive: boolean; folded: string; compiled?: RegExp }[]
    > {
        const cached = this.phraseCache.get(guildId);
        if (cached && Date.now() - cached.loadedAt < this.PHRASE_CACHE_TTL) {
            return cached.phrases;
        }

        try {
            const rows = await this.db.spamBlockedPhrase.findMany({
                where: { guildId },
                select: { phrase: true, isRegex: true, caseSensitive: true },
            });
            const phrases = rows.map((r: { phrase: string; isRegex: boolean; caseSensitive: boolean }) => {
                let compiled: RegExp | undefined;
                if (r.isRegex) {
                    try {
                        compiled = new RegExp(r.phrase, r.caseSensitive ? '' : 'i');
                    } catch {
                        compiled = undefined;
                    }
                }
                return {
                    phrase: r.phrase,
                    isRegex: r.isRegex,
                    caseSensitive: r.caseSensitive,
                    folded: r.isRegex ? '' : normalizeText(r.phrase),
                    compiled,
                };
            });
            this.phraseCache.set(guildId, { phrases, loadedAt: Date.now() });
            return phrases;
        } catch {
            return [];
        }
    }

    // Called by API when a phrase is added/removed, to flush the cache
    invalidatePhraseCache(guildId: string): void {
        this.phraseCache.delete(guildId);
    }
}
