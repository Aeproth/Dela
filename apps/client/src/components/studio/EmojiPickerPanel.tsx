import React, { useMemo, useState } from 'react';
import { Search, X } from 'lucide-react';
import {
  EMOJI_CATEGORIES,
  SKIN_TONES,
  applySkinTone,
  getEmojisByCategory,
  loadPreferredSkinTone,
  loadRecentEmojis,
  recordRecentEmoji,
  savePreferredSkinTone,
  searchEmojis,
  type EmojiCategoryId,
  type SkinToneId,
} from '../../lib/emoji-catalog.js';

interface EmojiPickerPanelProps {
  onSelect: (emoji: string) => void;
}

const DEFAULT_POPULAR_EMOJIS: readonly string[] = [
  '✨',
  '❤️',
  '🔥',
  '🎉',
  '😊',
  '😂',
  '🥰',
  '☕',
  '☀️',
  '🫶',
  '👍',
  '🙌',
  '🥳',
  '😎',
  '🥺',
  '💡',
  '📌',
  '🎨',
];

export function EmojiPickerPanel({ onSelect }: EmojiPickerPanelProps) {
  const [recentEmojis, setRecentEmojis] = useState<string[]>(() => loadRecentEmojis());
  const [category, setCategory] = useState<EmojiCategoryId>('recent');
  const [query, setQuery] = useState('');
  const [skinTone, setSkinTone] = useState<SkinToneId>(() => loadPreferredSkinTone());
  const [customEmoji, setCustomEmoji] = useState('');

  const trimmedQuery = query.trim();

  const displayedItems = useMemo(() => {
    if (trimmedQuery) {
      return searchEmojis(trimmedQuery).map((entry) => ({
        key: `${entry.category}:${entry.name}`,
        value: applySkinTone(entry, skinTone),
        label: entry.name,
      }));
    }
    if (category === 'recent') {
      const source = recentEmojis.length > 0 ? recentEmojis : DEFAULT_POPULAR_EMOJIS;
      return source.map((em, idx) => ({
        key: `recent:${idx}:${em}`,
        value: em,
        label: recentEmojis.length > 0 ? `Recent ${em}` : `Popular ${em}`,
      }));
    }
    return getEmojisByCategory(category).map((entry) => ({
      key: `${entry.category}:${entry.name}`,
      value: applySkinTone(entry, skinTone),
      label: entry.name,
    }));
  }, [category, recentEmojis, skinTone, trimmedQuery]);

  function handlePick(emoji: string) {
    const cleaned = emoji.trim();
    if (!cleaned) return;
    setRecentEmojis(recordRecentEmoji(cleaned));
    onSelect(cleaned);
  }

  function handleSkinToneChange(next: SkinToneId) {
    setSkinTone(next);
    savePreferredSkinTone(next);
  }

  const activeCategoryMeta =
    EMOJI_CATEGORIES.find((c) => c.id === category) ?? EMOJI_CATEGORIES[1]!;

  return (
    <div className="emoji-picker-panel" aria-label="Emoji picker">
      <div className="emoji-picker-header">
        <h4>Emojis</h4>
        <div
          className="emoji-tone-bar"
          role="radiogroup"
          aria-label="Emoji skin tone"
        >
          {SKIN_TONES.map((tone) => (
            <button
              key={tone.id}
              type="button"
              role="radio"
              aria-checked={skinTone === tone.id}
              aria-label={tone.label}
              title={tone.label}
              className="emoji-tone-dot"
              style={{ background: tone.swatch }}
              onClick={() => handleSkinToneChange(tone.id)}
            />
          ))}
        </div>
      </div>

      <div className="emoji-search-wrap">
        <Search size={13} className="emoji-search-icon" aria-hidden="true" />
        <input
          type="search"
          className="pane-input emoji-search-input"
          placeholder="Search emojis (e.g. heart, kaffe)…"
          aria-label="Search emojis"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query && (
          <button
            type="button"
            className="emoji-search-clear"
            aria-label="Clear emoji search"
            onClick={() => setQuery('')}
          >
            <X size={12} />
          </button>
        )}
      </div>

      {!trimmedQuery && (
        <div
          className="emoji-category-tabs"
          role="tablist"
          aria-label="Emoji categories"
        >
          {EMOJI_CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              type="button"
              role="tab"
              aria-selected={category === cat.id}
              aria-label={cat.label}
              title={cat.label}
              className="emoji-cat-btn"
              onClick={() => setCategory(cat.id)}
            >
              {cat.icon}
            </button>
          ))}
        </div>
      )}

      <div className="emoji-section-caption">
        {trimmedQuery
          ? `Results (${displayedItems.length})`
          : category === 'recent' && recentEmojis.length === 0
            ? 'Popular & Quick Picks'
            : activeCategoryMeta.label}
      </div>

      {displayedItems.length === 0 ? (
        <div className="emoji-empty-hint">
          {trimmedQuery
            ? `No emojis matching "${trimmedQuery}".`
            : 'Tap any emoji to save it in Recent.'}
        </div>
      ) : (
        <div className="emoji-grid emoji-grid--scroll" role="listbox" aria-label="Emoji list">
          {displayedItems.map((item) => (
            <button
              key={item.key}
              type="button"
              className="emoji-btn"
              title={item.label}
              onClick={() => handlePick(item.value)}
            >
              {item.value}
            </button>
          ))}
        </div>
      )}

      <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
        <input
          className="pane-input"
          style={{ padding: '7px 10px', fontSize: 13 }}
          placeholder="Any emoji or combo…"
          aria-label="Custom emoji"
          value={customEmoji}
          maxLength={32}
          onChange={(e) => setCustomEmoji(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && customEmoji.trim()) {
              e.preventDefault();
              handlePick(customEmoji);
              setCustomEmoji('');
            }
          }}
        />
        <button
          type="button"
          className="pane-button pane-button--secondary"
          style={{ height: 34, padding: '0 12px', fontSize: 12 }}
          onClick={() => {
            if (customEmoji.trim()) {
              handlePick(customEmoji);
              setCustomEmoji('');
            }
          }}
        >
          Add
        </button>
      </div>

      <div className="emoji-attribution">
        Unicode · Google Noto Color Emoji (OFL-1.1)
      </div>
    </div>
  );
}
