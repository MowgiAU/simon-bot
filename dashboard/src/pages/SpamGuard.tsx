import React, { useState, useEffect, useCallback } from 'react';
import { colors, spacing, borderRadius } from '../theme/theme';
import { ChannelSelect } from '../components/ChannelSelect';
import { RoleSelect } from '../components/RoleSelect';
import { useAuth } from '../components/AuthProvider';
import {
    ShieldCheck, Trash2, AlertTriangle, RefreshCw, Save, Plus, X,
    Clock, Zap, Hash, ImageOff, Eye, EyeOff, Link, Loader, MessageSquareWarning,
} from 'lucide-react';

const API = import.meta.env.VITE_API_URL ?? '';

interface SpamGuardSettings {
    id: string;
    guildId: string;
    enabled: boolean;
    attachmentLimit: number;
    attachmentWindowSec: number;
    channelSpreadLimit: number;
    channelSpreadWindowSec: number;
    action: 'timeout' | 'ban' | 'kick' | 'delete_only';
    timeoutMinutes: number;
    alertChannelId: string | null;
    exemptRoles: string[];
    updatedAt: string;
}

interface SpamImageHash {
    id: string;
    guildId: string;
    hash: string;
    description: string | null;
    imageUrl: string | null;
    addedByMod: string | null;
    hitCount: number;
    createdAt: string;
}

interface SpamIncident {
    id: string;
    guildId: string;
    userId: string;
    username: string;
    triggerType: string;
    action: string;
    channelId: string | null;
    messageIds: string[];
    details: string | null;
    createdAt: string;
}

interface SpamBlockedPhrase {
    id: string;
    guildId: string;
    phrase: string;
    description: string | null;
    addedByMod: string | null;
    isRegex: boolean;
    caseSensitive: boolean;
    hitCount: number;
    createdAt: string;
}

const TRIGGER_LABELS: Record<string, string> = {
    attachment_flood: 'Attachment Flood',
    channel_spread: 'Multi-channel Spread',
    duplicate_crosspost: 'Same Message Across Channels',
    known_hash: 'Known Spam Image',
    blocked_phrase: 'Blocked Phrase',
};

const ACTION_LABELS: Record<string, string> = {
    timeout: 'Timeout',
    ban: 'Ban',
    kick: 'Kick',
    delete_only: 'Delete Only',
};

export const SpamGuardPage: React.FC = () => {
    const { selectedGuild } = useAuth();
    const guildId = selectedGuild?.id;

    const [settings, setSettings] = useState<SpamGuardSettings | null>(null);
    const [hashes, setHashes] = useState<SpamImageHash[]>([]);
    const [phrases, setPhrases] = useState<SpamBlockedPhrase[]>([]);
    const [incidents, setIncidents] = useState<SpamIncident[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
    const [activeTab, setActiveTab] = useState<'settings' | 'phrases' | 'hashes' | 'incidents'>('settings');

    // New hash form
    const [newHash, setNewHash] = useState('');
    const [newHashDesc, setNewHashDesc] = useState('');
    const [addingHash, setAddingHash] = useState(false);

    // New phrase form
    const [newPhrase, setNewPhrase] = useState('');
    const [newPhraseDesc, setNewPhraseDesc] = useState('');
    const [newPhraseRegex, setNewPhraseRegex] = useState(false);
    const [newPhraseCS, setNewPhraseCS] = useState(false);
    const [addingPhrase, setAddingPhrase] = useState(false);

    // Compute hash from URL
    const [hashUrl, setHashUrl] = useState('');
    const [computedImageUrl, setComputedImageUrl] = useState(''); // survives hashUrl being cleared below
    const [computing, setComputing] = useState(false);
    // Entries whose reference image no longer loads (expired source URL). Hiding the
    // <img> on error left a blank gap, which read as "no image saved" — these need to
    // be visibly distinct from entries that never had one.
    const [brokenPreviews, setBrokenPreviews] = useState<Set<string>>(new Set());

    const computeHashFromUrl = async () => {
        if (!guildId || !hashUrl.trim()) return;
        setComputing(true);
        try {
            const res = await fetch(`${API}/api/spam-guard/compute-hash/${guildId}`, {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: hashUrl.trim() }),
            });
            const data = await res.json();
            if (data.error) throw new Error(data.error);
            setNewHash(data.hash);
            // Prefer the durable copy the API archived; the source link (a Discord CDN
            // URL, usually) expires and would leave a dead preview behind.
            setComputedImageUrl(data.imageUrl || hashUrl.trim());
            setHashUrl('');
            showMsg('success', `Hash computed: ${data.hash}`);
        } catch (e: any) {
            showMsg('error', e.message || 'Failed to compute hash');
        } finally {
            setComputing(false);
        }
    };

    const showMsg = (type: 'success' | 'error', text: string) => {
        setMsg({ type, text });
        setTimeout(() => setMsg(null), 3500);
    };

    const loadAll = useCallback(async () => {
        if (!guildId) return;
        setLoading(true);
        try {
            const [s, h, p, i] = await Promise.all([
                fetch(`${API}/api/spam-guard/settings/${guildId}`, { credentials: 'include' }).then(r => r.json()),
                fetch(`${API}/api/spam-guard/hashes/${guildId}`, { credentials: 'include' }).then(r => r.json()),
                fetch(`${API}/api/spam-guard/phrases/${guildId}`, { credentials: 'include' }).then(r => r.json()),
                fetch(`${API}/api/spam-guard/incidents/${guildId}?limit=50`, { credentials: 'include' }).then(r => r.json()),
            ]);
            if (!s.error) setSettings(s);
            if (Array.isArray(h)) setHashes(h);
            if (Array.isArray(p)) setPhrases(p);
            if (Array.isArray(i)) setIncidents(i);
        } catch {
            showMsg('error', 'Failed to load settings');
        } finally {
            setLoading(false);
        }
    }, [guildId]);

    useEffect(() => { loadAll(); }, [loadAll]);

    const save = async () => {
        if (!settings || !guildId) return;
        setSaving(true);
        try {
            const res = await fetch(`${API}/api/spam-guard/settings/${guildId}`, {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(settings),
            });
            const data = await res.json();
            if (data.error) throw new Error(data.error);
            setSettings(data);
            showMsg('success', 'Settings saved');
        } catch (e: any) {
            showMsg('error', e.message || 'Failed to save');
        } finally {
            setSaving(false);
        }
    };

    const addHash = async () => {
        if (!guildId || !newHash.trim()) return;
        setAddingHash(true);
        try {
            const res = await fetch(`${API}/api/spam-guard/hashes/${guildId}`, {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    hash: newHash.trim().toLowerCase(),
                    description: newHashDesc.trim() || null,
                    // Stores the reference image so mods can visually review this entry later —
                    // a bare hash number tells you nothing when auditing the blocklist.
                    // computedImageUrl is the URL that was actually used to compute this hash
                    // (Step 1) — hashUrl itself gets cleared right after computing, but covers
                    // the case where a URL was typed but "Compute Hash" was never clicked.
                    imageUrl: computedImageUrl.trim() || hashUrl.trim() || null,
                }),
            });
            const data = await res.json();
            if (data.error) throw new Error(data.error);
            setHashes(prev => [data, ...prev.filter(h => h.id !== data.id)]);
            setNewHash('');
            setNewHashDesc('');
            setHashUrl('');
            setComputedImageUrl('');
            showMsg('success', 'Hash added to blocklist');
        } catch (e: any) {
            showMsg('error', e.message || 'Failed to add hash');
        } finally {
            setAddingHash(false);
        }
    };

    const deleteHash = async (hashId: string) => {
        if (!guildId) return;
        try {
            await fetch(`${API}/api/spam-guard/hashes/${guildId}/${hashId}`, {
                method: 'DELETE',
                credentials: 'include',
            });
            setHashes(prev => prev.filter(h => h.id !== hashId));
        } catch {
            showMsg('error', 'Failed to delete hash');
        }
    };

    const addPhrase = async () => {
        if (!guildId || !newPhrase.trim()) return;
        setAddingPhrase(true);
        try {
            const res = await fetch(`${API}/api/spam-guard/phrases/${guildId}`, {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    phrase: newPhrase.trim(),
                    description: newPhraseDesc.trim() || null,
                    isRegex: newPhraseRegex,
                    caseSensitive: newPhraseCS,
                }),
            });
            const data = await res.json();
            if (data.error) throw new Error(data.error);
            setPhrases(prev => [data, ...prev.filter(p => p.id !== data.id)]);
            setNewPhrase('');
            setNewPhraseDesc('');
            setNewPhraseRegex(false);
            setNewPhraseCS(false);
            showMsg('success', 'Phrase added to blocklist (active within 5 min)');
        } catch (e: any) {
            showMsg('error', e.message || 'Failed to add phrase');
        } finally {
            setAddingPhrase(false);
        }
    };

    const deletePhrase = async (phraseId: string) => {
        if (!guildId) return;
        try {
            await fetch(`${API}/api/spam-guard/phrases/${guildId}/${phraseId}`, {
                method: 'DELETE',
                credentials: 'include',
            });
            setPhrases(prev => prev.filter(p => p.id !== phraseId));
        } catch {
            showMsg('error', 'Failed to delete phrase');
        }
    };

    const update = (patch: Partial<SpamGuardSettings>) =>
        setSettings(prev => prev ? { ...prev, ...patch } : prev);

    if (loading) return (
        <div style={{ color: colors.textSecondary, padding: spacing.xxl }}>Loading...</div>
    );

    if (!settings) return (
        <div style={{ color: colors.error, padding: spacing.xxl }}>Failed to load SpamGuard settings.</div>
    );

    return (
        <div style={{ padding: spacing.xxl, maxWidth: '860px' }}>
            <style>{`@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`}</style>
            {/* Header */}
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: '24px' }}>
                <ShieldCheck size={32} color={colors.primary} style={{ marginRight: '16px', flexShrink: 0 }} />
                <div>
                    <h1 style={{ margin: 0, color: colors.textPrimary }}>Spam Guard</h1>
                    <p style={{ margin: '4px 0 0', color: colors.textSecondary }}>
                        Stops hijacked-account spam — behavioral tripwire + perceptual image hash blocklist
                    </p>
                </div>
            </div>

            {/* Explanation */}
            <div className="settings-explanation" style={{
                background: 'linear-gradient(118deg, rgba(36, 44, 61, 0.8), rgba(26, 30, 46, 0.9))',
                border: '1px solid #3E455633',
                padding: spacing.md,
                borderRadius: borderRadius.md,
                marginBottom: '24px',
                borderLeft: `4px solid ${colors.primary}`,
            }}>
                <p style={{ margin: 0, color: colors.textPrimary, fontSize: '14px', lineHeight: 1.6 }}>
                    SpamGuard uses three layers of detection. <strong>Layer 1 — Behavioral:</strong> automatically
                    acts when a member sends too many attachments in a short window, spreads them across multiple
                    channels rapidly, or pastes the same message into several channels at once.
                    <strong> Layer 2 — Image Hash:</strong> computes a perceptual fingerprint of each image and blocks
                    known spam images even when re-uploaded to a new URL; behavioral catches add their images to the
                    blocklist automatically. <strong>Layer 3 — Phrase Blocklist:</strong> matches blocked text through
                    homoglyphs, zero-width characters and spaced-out letters, across message text, embeds and
                    filenames. All three also run on edited messages.
                </p>
            </div>

            {/* Status bar */}
            <div style={{ display: 'flex', alignItems: 'center', gap: spacing.md, marginBottom: '24px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: spacing.sm, cursor: 'pointer' }}>
                    <input
                        type="checkbox"
                        checked={settings.enabled}
                        onChange={e => update({ enabled: e.target.checked })}
                        style={{ width: 18, height: 18, accentColor: colors.primary }}
                    />
                    <span style={{ color: colors.textPrimary, fontWeight: 600 }}>
                        SpamGuard {settings.enabled ? 'Enabled' : 'Disabled'}
                    </span>
                </label>
            </div>

            {/* Toast */}
            {msg && (
                <div style={{
                    padding: '10px 16px',
                    borderRadius: borderRadius.md,
                    marginBottom: '16px',
                    backgroundColor: msg.type === 'success' ? `${colors.success}22` : `${colors.error}22`,
                    border: `1px solid ${msg.type === 'success' ? colors.success : colors.error}`,
                    color: msg.type === 'success' ? colors.success : colors.error,
                    fontSize: '14px',
                }}>
                    {msg.text}
                </div>
            )}

            {/* Tabs */}
            <div style={{ display: 'flex', gap: '8px', marginBottom: '24px', flexWrap: 'wrap' }}>
                {(['settings', 'phrases', 'hashes', 'incidents'] as const).map(tab => (
                    <button
                        key={tab}
                        onClick={() => setActiveTab(tab)}
                        style={{
                            padding: '8px 18px',
                            borderRadius: borderRadius.md,
                            border: `1px solid ${activeTab === tab ? colors.primary : colors.border}`,
                            backgroundColor: activeTab === tab ? `${colors.primary}22` : colors.surface,
                            color: activeTab === tab ? colors.primary : colors.textSecondary,
                            cursor: 'pointer',
                            fontSize: '14px',
                            fontWeight: activeTab === tab ? 600 : 400,
                            textTransform: 'capitalize',
                        }}
                    >
                        {tab === 'hashes' ? `Image Hashes (${hashes.length})` :
                         tab === 'phrases' ? `Phrase Blocklist (${phrases.length})` :
                         tab === 'incidents' ? `Incidents (${incidents.length})` :
                         'Settings'}
                    </button>
                ))}
            </div>

            {/* ── Tab: Settings ── */}
            {activeTab === 'settings' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>

                    {/* Layer 1: Attachment Flood */}
                    <div style={{
                        backgroundColor: colors.surface,
                        borderRadius: borderRadius.lg,
                        padding: '20px',
                        border: `1px solid ${colors.border}`,
                    }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
                            <Zap size={18} color={colors.warning} />
                            <h3 style={{ margin: 0, color: colors.textPrimary }}>Attachment Flood Detection</h3>
                        </div>
                        <p style={{ margin: '0 0 16px', color: colors.textSecondary, fontSize: '13px' }}>
                            Triggers when a user sends more than <strong>{settings.attachmentLimit} attachments</strong> within{' '}
                            <strong>{settings.attachmentWindowSec} seconds</strong>.
                        </p>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                            <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                <span style={{ color: colors.textSecondary, fontSize: '13px' }}>Max Attachments</span>
                                <input
                                    type="number"
                                    min={2}
                                    max={20}
                                    value={settings.attachmentLimit}
                                    onChange={e => update({ attachmentLimit: Math.max(2, parseInt(e.target.value) || 3) })}
                                    style={inputStyle}
                                />
                            </label>
                            <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                <span style={{ color: colors.textSecondary, fontSize: '13px' }}>Time Window (seconds)</span>
                                <input
                                    type="number"
                                    min={5}
                                    max={300}
                                    value={settings.attachmentWindowSec}
                                    onChange={e => update({ attachmentWindowSec: Math.max(5, parseInt(e.target.value) || 15) })}
                                    style={inputStyle}
                                />
                            </label>
                        </div>
                    </div>

                    {/* Layer 1: Channel Spread */}
                    <div style={{
                        backgroundColor: colors.surface,
                        borderRadius: borderRadius.lg,
                        padding: '20px',
                        border: `1px solid ${colors.border}`,
                    }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
                            <Hash size={18} color={colors.accent} />
                            <h3 style={{ margin: 0, color: colors.textPrimary }}>Multi-Channel Spread Detection</h3>
                        </div>
                        <p style={{ margin: '0 0 16px', color: colors.textSecondary, fontSize: '13px' }}>
                            Triggers when a user posts attachments in <strong>{settings.channelSpreadLimit} or more channels</strong> within{' '}
                            <strong>{settings.channelSpreadWindowSec} seconds</strong> — or pastes the same message into
                            that many channels in the same window, which catches link spam that carries no attachment.
                        </p>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                            <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                <span style={{ color: colors.textSecondary, fontSize: '13px' }}>Channel Spread Limit</span>
                                <input
                                    type="number"
                                    min={2}
                                    max={20}
                                    value={settings.channelSpreadLimit}
                                    onChange={e => update({ channelSpreadLimit: Math.max(2, parseInt(e.target.value) || 3) })}
                                    style={inputStyle}
                                />
                            </label>
                            <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                <span style={{ color: colors.textSecondary, fontSize: '13px' }}>Time Window (seconds)</span>
                                <input
                                    type="number"
                                    min={5}
                                    max={300}
                                    value={settings.channelSpreadWindowSec}
                                    onChange={e => update({ channelSpreadWindowSec: Math.max(5, parseInt(e.target.value) || 30) })}
                                    style={inputStyle}
                                />
                            </label>
                        </div>
                    </div>

                    {/* Action */}
                    <div style={{
                        backgroundColor: colors.surface,
                        borderRadius: borderRadius.lg,
                        padding: '20px',
                        border: `1px solid ${colors.border}`,
                    }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
                            <AlertTriangle size={18} color={colors.error} />
                            <h3 style={{ margin: 0, color: colors.textPrimary }}>Action on Detection</h3>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                            <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                <span style={{ color: colors.textSecondary, fontSize: '13px' }}>Action</span>
                                <select
                                    value={settings.action}
                                    onChange={e => update({ action: e.target.value as any })}
                                    style={inputStyle}
                                >
                                    <option value="timeout">Timeout</option>
                                    <option value="kick">Kick</option>
                                    <option value="ban">Ban</option>
                                    <option value="delete_only">Delete Only (no punishment)</option>
                                </select>
                            </label>
                            {settings.action === 'timeout' && (
                                <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                    <span style={{ color: colors.textSecondary, fontSize: '13px' }}>Timeout Duration (minutes)</span>
                                    <input
                                        type="number"
                                        min={1}
                                        max={40320}
                                        value={settings.timeoutMinutes}
                                        onChange={e => update({ timeoutMinutes: Math.max(1, parseInt(e.target.value) || 10) })}
                                        style={inputStyle}
                                    />
                                </label>
                            )}
                        </div>
                    </div>

                    {/* Alert Channel */}
                    <div style={{
                        backgroundColor: colors.surface,
                        borderRadius: borderRadius.lg,
                        padding: '20px',
                        border: `1px solid ${colors.border}`,
                    }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
                            <Clock size={18} color={colors.primary} />
                            <h3 style={{ margin: 0, color: colors.textPrimary }}>Notifications</h3>
                        </div>
                        <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                            <span style={{ color: colors.textSecondary, fontSize: '13px' }}>Alert Channel (optional)</span>
                            <ChannelSelect
                                guildId={guildId!}
                                value={settings.alertChannelId ?? ''}
                                onChange={v => { const val = Array.isArray(v) ? v[0] : v; update({ alertChannelId: val || null }); }}
                                placeholder="Select a channel for mod alerts..."
                            />
                        </label>
                    </div>

                    {/* Exempt Roles */}
                    <div style={{
                        backgroundColor: colors.surface,
                        borderRadius: borderRadius.lg,
                        padding: '20px',
                        border: `1px solid ${colors.border}`,
                    }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                            <ShieldCheck size={18} color={colors.primary} />
                            <h3 style={{ margin: 0, color: colors.textPrimary }}>Bypass Roles</h3>
                        </div>
                        <p style={{ margin: '0 0 12px', color: colors.textSecondary, fontSize: '13px' }}>
                            Members with any of these roles will be completely exempt from spam detection.
                        </p>
                        <RoleSelect
                            guildId={guildId!}
                            value={settings.exemptRoles}
                            onChange={v => update({ exemptRoles: Array.isArray(v) ? v : v ? [v] : [] })}
                            placeholder="Select roles to bypass spam guard..."
                            multiple={true}
                        />
                    </div>

                    {/* Save */}
                    <button
                        onClick={save}
                        disabled={saving}
                        style={{
                            padding: '10px 24px',
                            borderRadius: borderRadius.md,
                            border: 'none',
                            backgroundColor: colors.primary,
                            color: '#fff',
                            cursor: saving ? 'not-allowed' : 'pointer',
                            opacity: saving ? 0.7 : 1,
                            fontWeight: 600,
                            fontSize: '14px',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '8px',
                            alignSelf: 'flex-start',
                        }}
                    >
                        <Save size={15} />
                        {saving ? 'Saving…' : 'Save Settings'}
                    </button>
                </div>
            )}

            {/* ── Tab: Phrase Blocklist ── */}
            {activeTab === 'phrases' && (
                <div>
                    <div style={{
                        backgroundColor: colors.surface,
                        borderRadius: borderRadius.lg,
                        padding: '20px',
                        border: `1px solid ${colors.border}`,
                        marginBottom: '20px',
                    }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' }}>
                            <MessageSquareWarning size={18} color={colors.primary} />
                            <h3 style={{ margin: 0, color: colors.textPrimary }}>Add Blocked Phrase</h3>
                        </div>
                        <p style={{ margin: '0 0 16px', color: colors.textSecondary, fontSize: '13px' }}>
                            Any message <strong>containing</strong> a blocked phrase will be auto-deleted and the
                            configured action (timeout/kick/ban) applied. Use this for repeating spam text such as
                            <em> "Server nuked by team X .gg/x"</em>. Matching is case-insensitive by default.
                            Changes propagate within ~5 minutes.
                        </p>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                            <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                <span style={{ color: colors.textSecondary, fontSize: '12px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                                    Phrase or full message to block
                                </span>
                                <textarea
                                    placeholder='e.g. Server nuked by team TRACERS .gg/tracers'
                                    value={newPhrase}
                                    onChange={e => setNewPhrase(e.target.value)}
                                    rows={3}
                                    maxLength={2000}
                                    style={{ ...inputStyle, fontFamily: 'monospace', resize: 'vertical', minHeight: 60 }}
                                />
                            </label>

                            <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                <span style={{ color: colors.textSecondary, fontSize: '12px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                                    Description (optional)
                                </span>
                                <input
                                    placeholder="e.g. TRACERS nuke spam Apr 2026"
                                    value={newPhraseDesc}
                                    onChange={e => setNewPhraseDesc(e.target.value)}
                                    style={inputStyle}
                                />
                            </label>

                            <div style={{ display: 'flex', gap: '20px', flexWrap: 'wrap', alignItems: 'center' }}>
                                <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', color: colors.textSecondary, fontSize: '13px' }}>
                                    <input
                                        type="checkbox"
                                        checked={newPhraseRegex}
                                        onChange={e => setNewPhraseRegex(e.target.checked)}
                                        style={{ accentColor: colors.primary }}
                                    />
                                    Treat as regex (advanced)
                                </label>
                                <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', color: colors.textSecondary, fontSize: '13px' }}>
                                    <input
                                        type="checkbox"
                                        checked={newPhraseCS}
                                        onChange={e => setNewPhraseCS(e.target.checked)}
                                        style={{ accentColor: colors.primary }}
                                    />
                                    Case-sensitive
                                </label>
                                <button
                                    onClick={addPhrase}
                                    disabled={addingPhrase || newPhrase.trim().length < 3}
                                    style={{
                                        padding: '9px 18px',
                                        borderRadius: borderRadius.md,
                                        border: 'none',
                                        backgroundColor: newPhrase.trim().length >= 3 ? colors.primary : colors.border,
                                        color: '#fff',
                                        cursor: newPhrase.trim().length >= 3 && !addingPhrase ? 'pointer' : 'not-allowed',
                                        fontWeight: 600,
                                        fontSize: '13px',
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '6px',
                                        marginLeft: 'auto',
                                    }}
                                >
                                    <Plus size={14} />
                                    {addingPhrase ? 'Adding…' : 'Add to Blocklist'}
                                </button>
                            </div>
                        </div>
                    </div>

                    {phrases.length === 0 ? (
                        <div style={{ color: colors.textTertiary, padding: '32px', textAlign: 'center', fontSize: '14px' }}>
                            No blocked phrases yet.
                        </div>
                    ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                            {phrases.map(p => (
                                <div
                                    key={p.id}
                                    style={{
                                        display: 'flex',
                                        alignItems: 'flex-start',
                                        justifyContent: 'space-between',
                                        padding: '12px 16px',
                                        backgroundColor: colors.surface,
                                        borderRadius: borderRadius.md,
                                        border: `1px solid ${colors.border}`,
                                        gap: '12px',
                                        flexWrap: 'wrap',
                                    }}
                                >
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                        <div style={{
                                            color: colors.textPrimary,
                                            fontSize: '13px',
                                            fontFamily: 'monospace',
                                            wordBreak: 'break-word',
                                            whiteSpace: 'pre-wrap',
                                        }}>
                                            {p.phrase}
                                        </div>
                                        <div style={{ display: 'flex', gap: '8px', marginTop: '6px', flexWrap: 'wrap' }}>
                                            {p.isRegex && (
                                                <span style={{
                                                    backgroundColor: `${colors.accent}22`,
                                                    color: colors.accent,
                                                    border: `1px solid ${colors.accent}44`,
                                                    borderRadius: borderRadius.pill,
                                                    padding: '1px 8px',
                                                    fontSize: '11px',
                                                    fontWeight: 600,
                                                }}>regex</span>
                                            )}
                                            {p.caseSensitive && (
                                                <span style={{
                                                    backgroundColor: `${colors.warning}22`,
                                                    color: colors.warning,
                                                    border: `1px solid ${colors.warning}44`,
                                                    borderRadius: borderRadius.pill,
                                                    padding: '1px 8px',
                                                    fontSize: '11px',
                                                    fontWeight: 600,
                                                }}>case-sensitive</span>
                                            )}
                                            {p.description && (
                                                <span style={{ color: colors.textSecondary, fontSize: '12px' }}>
                                                    {p.description}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                        {p.hitCount > 0 && (
                                            <span style={{
                                                backgroundColor: `${colors.error}22`,
                                                color: colors.error,
                                                border: `1px solid ${colors.error}44`,
                                                borderRadius: borderRadius.pill,
                                                padding: '2px 8px',
                                                fontSize: '12px',
                                                fontWeight: 600,
                                            }}>
                                                {p.hitCount} hit{p.hitCount !== 1 ? 's' : ''}
                                            </span>
                                        )}
                                        <span style={{ color: colors.textTertiary, fontSize: '12px' }}>
                                            {new Date(p.createdAt).toLocaleDateString()}
                                        </span>
                                        <button
                                            onClick={() => deletePhrase(p.id)}
                                            style={{
                                                background: 'none',
                                                border: 'none',
                                                cursor: 'pointer',
                                                color: colors.error,
                                                padding: '4px',
                                                display: 'flex',
                                                alignItems: 'center',
                                            }}
                                            title="Delete phrase"
                                        >
                                            <Trash2 size={15} />
                                        </button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* ── Tab: Hash Blocklist ── */}
            {activeTab === 'hashes' && (
                <div>
                    <div style={{
                        backgroundColor: colors.surface,
                        borderRadius: borderRadius.lg,
                        padding: '20px',
                        border: `1px solid ${colors.border}`,
                        marginBottom: '20px',
                    }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' }}>
                            <ImageOff size={18} color={colors.primary} />
                            <h3 style={{ margin: 0, color: colors.textPrimary }}>Add Image Hash</h3>
                        </div>
                        <p style={{ margin: '0 0 16px', color: colors.textSecondary, fontSize: '13px' }}>
                            Paste a 16-character perceptual hash (dHash) of a known spam image. The bot will block
                            any image with a similar visual fingerprint even if uploaded to a new URL.
                        </p>

                        {/* Step 1: Compute from URL */}
                        <div style={{
                            backgroundColor: colors.background,
                            borderRadius: borderRadius.md,
                            padding: '14px',
                            marginBottom: '14px',
                            border: `1px solid ${colors.border}`,
                        }}>
                            <p style={{ margin: '0 0 10px', color: colors.textSecondary, fontSize: '12px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                                Step 1 — Compute hash from image URL
                            </p>
                            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                                <input
                                    placeholder="Paste image URL (right-click image → Copy image link)"
                                    value={hashUrl}
                                    onChange={e => setHashUrl(e.target.value)}
                                    onKeyDown={e => e.key === 'Enter' && computeHashFromUrl()}
                                    style={{ ...inputStyle, flex: '1 1 300px' }}
                                />
                                <button
                                    onClick={computeHashFromUrl}
                                    disabled={computing || !hashUrl.trim()}
                                    style={{
                                        padding: '9px 16px',
                                        borderRadius: borderRadius.md,
                                        border: 'none',
                                        backgroundColor: hashUrl.trim() ? colors.accent : colors.border,
                                        color: '#fff',
                                        cursor: hashUrl.trim() && !computing ? 'pointer' : 'not-allowed',
                                        fontWeight: 600,
                                        fontSize: '13px',
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '6px',
                                        whiteSpace: 'nowrap',
                                    }}
                                >
                                    {computing ? <Loader size={13} style={{ animation: 'spin 1s linear infinite' }} /> : <Link size={13} />}
                                    {computing ? 'Computing…' : 'Compute Hash'}
                                </button>
                            </div>
                        </div>

                        {/* Step 2: Add the hash */}
                        <div>
                            <p style={{ margin: '0 0 10px', color: colors.textSecondary, fontSize: '12px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                                Step 2 — Add to blocklist
                            </p>
                            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                                <input
                                    placeholder="16-char hex hash (auto-filled from URL above)"
                                    value={newHash}
                                    onChange={e => setNewHash(e.target.value.toLowerCase().replace(/[^0-9a-f]/g, ''))}
                                    maxLength={16}
                                    style={{ ...inputStyle, flex: '1 1 220px', fontFamily: 'monospace', color: newHash.length === 16 ? colors.accent : colors.textPrimary }}
                                />
                                <input
                                    placeholder="Description (optional, e.g. 'Crypto scam Apr 2026')"
                                    value={newHashDesc}
                                    onChange={e => setNewHashDesc(e.target.value)}
                                    style={{ ...inputStyle, flex: '2 1 280px' }}
                                />
                                <input
                                    placeholder="Image URL (optional — for pasted/pre-computed hashes)"
                                    value={computedImageUrl}
                                    onChange={e => setComputedImageUrl(e.target.value)}
                                    style={{ ...inputStyle, flex: '2 1 280px' }}
                                />
                                <button
                                    onClick={addHash}
                                    disabled={addingHash || newHash.length !== 16}
                                    style={{
                                        padding: '9px 18px',
                                        borderRadius: borderRadius.md,
                                        border: 'none',
                                        backgroundColor: newHash.length === 16 ? colors.primary : colors.border,
                                        color: '#fff',
                                        cursor: newHash.length === 16 ? 'pointer' : 'not-allowed',
                                        fontWeight: 600,
                                        fontSize: '13px',
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '6px',
                                    }}
                                >
                                    <Plus size={14} />
                                    Add to Blocklist
                                </button>
                            </div>
                        </div>
                    </div>

                    {hashes.length === 0 ? (
                        <div style={{ color: colors.textTertiary, padding: '32px', textAlign: 'center', fontSize: '14px' }}>
                            No image hashes in the blocklist yet.
                        </div>
                    ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                            {hashes.map(h => (
                                <div
                                    key={h.id}
                                    style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        padding: '12px 16px',
                                        backgroundColor: colors.surface,
                                        borderRadius: borderRadius.md,
                                        border: `1px solid ${colors.border}`,
                                        gap: '12px',
                                        flexWrap: 'wrap',
                                    }}
                                >
                                    {h.imageUrl && !brokenPreviews.has(h.id) ? (
                                        <a href={h.imageUrl} target="_blank" rel="noopener noreferrer" title="Open full image">
                                            <img
                                                src={h.imageUrl}
                                                alt=""
                                                referrerPolicy="no-referrer"
                                                style={{ width: 40, height: 40, borderRadius: borderRadius.sm, objectFit: 'cover', flexShrink: 0, border: `1px solid ${colors.border}` }}
                                                onError={() => setBrokenPreviews(prev => new Set(prev).add(h.id))}
                                            />
                                        </a>
                                    ) : (
                                        <div
                                            title={h.imageUrl
                                                ? 'Reference image is no longer available — the original link expired. The hash still works; re-add the entry from a live copy to restore the preview.'
                                                : 'No reference image saved for this entry'}
                                            style={{ width: 40, height: 40, borderRadius: borderRadius.sm, flexShrink: 0, border: `1px dashed ${h.imageUrl ? colors.warning : colors.border}`, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                                        >
                                            <ImageOff size={16} color={h.imageUrl ? colors.warning : colors.textTertiary} />
                                        </div>
                                    )}
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                        <code style={{
                                            color: colors.accent,
                                            fontSize: '13px',
                                            fontFamily: 'monospace',
                                            letterSpacing: '0.05em',
                                        }}>
                                            {h.hash}
                                        </code>
                                        {h.description && (
                                            <span style={{ color: colors.textSecondary, fontSize: '13px', marginLeft: '10px' }}>
                                                — {h.description}
                                            </span>
                                        )}
                                    </div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                        {h.hitCount > 0 && (
                                            <span style={{
                                                backgroundColor: `${colors.error}22`,
                                                color: colors.error,
                                                border: `1px solid ${colors.error}44`,
                                                borderRadius: borderRadius.pill,
                                                padding: '2px 8px',
                                                fontSize: '12px',
                                                fontWeight: 600,
                                            }}>
                                                {h.hitCount} hit{h.hitCount !== 1 ? 's' : ''}
                                            </span>
                                        )}
                                        <span style={{ color: colors.textTertiary, fontSize: '12px' }}>
                                            {new Date(h.createdAt).toLocaleDateString()}
                                        </span>
                                        <button
                                            onClick={() => deleteHash(h.id)}
                                            style={{
                                                background: 'none',
                                                border: 'none',
                                                cursor: 'pointer',
                                                color: colors.error,
                                                padding: '4px',
                                                display: 'flex',
                                                alignItems: 'center',
                                            }}
                                            title="Delete hash"
                                        >
                                            <Trash2 size={15} />
                                        </button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* ── Tab: Incidents ── */}
            {activeTab === 'incidents' && (
                <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                        <span style={{ color: colors.textSecondary, fontSize: '14px' }}>
                            Last 50 incidents
                        </span>
                        <button
                            onClick={loadAll}
                            style={{
                                background: 'none',
                                border: `1px solid ${colors.border}`,
                                borderRadius: borderRadius.md,
                                color: colors.textSecondary,
                                cursor: 'pointer',
                                padding: '6px 12px',
                                fontSize: '13px',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '6px',
                            }}
                        >
                            <RefreshCw size={13} />
                            Refresh
                        </button>
                    </div>

                    {incidents.length === 0 ? (
                        <div style={{ color: colors.textTertiary, padding: '32px', textAlign: 'center', fontSize: '14px' }}>
                            No incidents recorded yet.
                        </div>
                    ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                            {incidents.map(inc => (
                                <div
                                    key={inc.id}
                                    style={{
                                        padding: '12px 16px',
                                        backgroundColor: colors.surface,
                                        borderRadius: borderRadius.md,
                                        border: `1px solid ${colors.border}`,
                                        display: 'grid',
                                        gridTemplateColumns: '1fr auto',
                                        gap: '8px',
                                    }}
                                >
                                    <div>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                            <span style={{ color: colors.textPrimary, fontWeight: 600, fontSize: '14px' }}>
                                                {inc.username}
                                            </span>
                                            <span style={{
                                                backgroundColor: triggerColor(inc.triggerType) + '22',
                                                color: triggerColor(inc.triggerType),
                                                border: `1px solid ${triggerColor(inc.triggerType)}44`,
                                                borderRadius: borderRadius.pill,
                                                padding: '1px 8px',
                                                fontSize: '11px',
                                                fontWeight: 600,
                                            }}>
                                                {TRIGGER_LABELS[inc.triggerType] ?? inc.triggerType}
                                            </span>
                                            <span style={{
                                                backgroundColor: `${colors.primary}22`,
                                                color: colors.primary,
                                                border: `1px solid ${colors.primary}44`,
                                                borderRadius: borderRadius.pill,
                                                padding: '1px 8px',
                                                fontSize: '11px',
                                            }}>
                                                {inc.action.replace(/_/g, ' ')}
                                            </span>
                                        </div>
                                        {inc.channelId && (
                                            <div style={{ color: colors.textTertiary, fontSize: '12px', marginTop: '4px' }}>
                                                in <strong style={{ color: colors.textSecondary }}>#{inc.channelId}</strong>
                                            </div>
                                        )}
                                    </div>
                                    <div style={{ color: colors.textTertiary, fontSize: '12px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                                        {new Date(inc.createdAt).toLocaleString()}
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

function triggerColor(type: string): string {
    if (type === 'known_hash') return colors.error;
    if (type === 'attachment_flood') return colors.warning;
    if (type === 'duplicate_crosspost') return colors.warning;
    return colors.accent;
}

const inputStyle: React.CSSProperties = {
    padding: '8px 12px',
    borderRadius: borderRadius.md,
    border: `1px solid ${colors.border}`,
    backgroundColor: colors.background,
    color: colors.textPrimary,
    fontSize: '14px',
    outline: 'none',
    width: '100%',
    boxSizing: 'border-box',
};
