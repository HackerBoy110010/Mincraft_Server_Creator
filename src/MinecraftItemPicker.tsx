import { useEffect, useMemo, useState } from 'react';
import { Button, Modal, TextInput } from '@carbon/react';
import atlasUrl from './assets/minecraft-picker-atlas.png';
import { normalizeResourceIdentifier } from './datapack-builder.mjs';
import {
  compareMinecraftVersions,
  findMinecraftCatalogEntry,
  getMinecraftCatalogEntryName,
  isMinecraftCatalogEntryAvailable,
  MINECRAFT_PICKER_CATALOG,
  validateMinecraftCatalogRecipes,
} from './minecraft-item-catalog.mjs';
import type { MinecraftPickerItem, MinecraftPickerLanguage, MinecraftPickerTag } from './minecraft-item-catalog.mjs';

type PickerRecord = MinecraftPickerItem | MinecraftPickerTag;
type PickerCategory = 'blocks' | 'items' | 'tags';

function isItem(record: PickerRecord): record is MinecraftPickerItem {
  return 'type' in record;
}

function iconStyle(sprite: number): React.CSSProperties {
  const { columns, rows } = MINECRAFT_PICKER_CATALOG.atlas;
  const column = sprite % columns;
  const row = Math.floor(sprite / columns);
  const x = columns <= 1 ? 0 : (column / (columns - 1)) * 100;
  const y = rows <= 1 ? 0 : (row / (rows - 1)) * 100;
  return {
    backgroundImage: `url("${atlasUrl}")`,
    backgroundPosition: `${x}% ${y}%`,
    backgroundSize: `${columns * 100}% ${rows * 100}%`,
  };
}

export function MinecraftItemIcon({ value, size = 'medium' }: { value: string; size?: 'small' | 'medium' | 'large' | 'hero' }) {
  const entry = findMinecraftCatalogEntry(value);
  const sprite = entry?.sprite ?? null;
  const fallback = value.trim().startsWith('#') ? '#' : value.trim() ? '?' : '＋';
  return (
    <span
      className={`minecraft-icon minecraft-icon--${size}${entry && 'type' in entry && entry.type === 'block' ? ' minecraft-icon--block' : ''}${value.trim().startsWith('#') ? ' minecraft-icon--tag' : ''}`}
      style={sprite === null ? undefined : iconStyle(sprite)}
      aria-hidden="true"
    >
      {sprite === null ? fallback : null}
    </span>
  );
}

function normalizedSearch(value: string): string {
  return value.trim().toLocaleLowerCase();
}

function entryMatches(record: PickerRecord, query: string): boolean {
  if (!query) return true;
  return normalizedSearch(record.name).includes(query)
    || normalizedSearch(record.nameEn).includes(query)
    || normalizedSearch(record.id).includes(query)
    || normalizedSearch(record.id.replace(/^#?minecraft:/, '')).includes(query);
}

function validateManualValue(value: string, mode: 'ingredient' | 'result', targetVersion: string): { value: string | null; error: string | null } {
  if (!value.trim()) return { value: null, error: null };
  try {
    const normalized = normalizeResourceIdentifier(value, { allowTag: mode === 'ingredient' });
    validateMinecraftCatalogRecipes([{
      id: 'item-picker',
      ingredients: mode === 'ingredient' ? [normalized] : [],
      resultId: mode === 'result' ? normalized : '',
    }], targetVersion);
    return { value: normalized, error: null };
  } catch (error) {
    return { value: null, error: error instanceof Error ? error.message : 'Item-ID oder Tag ist ungültig.' };
  }
}

export function MinecraftItemPickerModal({
  open,
  mode,
  targetVersion,
  currentValue,
  language,
  onLanguageChange,
  onSelect,
  onClose,
}: {
  open: boolean;
  mode: 'ingredient' | 'result';
  targetVersion: string;
  currentValue: string;
  language: MinecraftPickerLanguage;
  onLanguageChange: (language: MinecraftPickerLanguage) => void;
  onSelect: (value: string) => void;
  onClose: () => void;
}) {
  const [category, setCategory] = useState<PickerCategory>('blocks');
  const [query, setQuery] = useState('');
  const [selectedValue, setSelectedValue] = useState('');
  const [manualValue, setManualValue] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(120);

  useEffect(() => {
    if (!open) return;
    const entry = findMinecraftCatalogEntry(currentValue);
    setQuery('');
    setVisibleLimit(120);
    if (entry) {
      setSelectedValue(currentValue);
      setManualValue('');
      setCategory('type' in entry ? (entry.type === 'block' ? 'blocks' : 'items') : 'tags');
    } else {
      setSelectedValue('');
      setManualValue(currentValue);
      setCategory(currentValue.trim().startsWith('#') ? 'tags' : 'blocks');
    }
  }, [currentValue, open, targetVersion]);

  const catalogVersionComparison = compareMinecraftVersions(targetVersion, MINECRAFT_PICKER_CATALOG.sourceVersion);
  const catalogVersionUnsupported = catalogVersionComparison === null || catalogVersionComparison > 0;
  const availableItems = useMemo(
    () => MINECRAFT_PICKER_CATALOG.items.filter((item) => isMinecraftCatalogEntryAvailable(item, targetVersion)),
    [targetVersion],
  );
  const availableBlocks = useMemo(() => availableItems.filter((item) => item.type === 'block'), [availableItems]);
  const availableRegularItems = useMemo(() => availableItems.filter((item) => item.type === 'item'), [availableItems]);
  const availableTags = useMemo(
    () => MINECRAFT_PICKER_CATALOG.tags.filter((tag) => isMinecraftCatalogEntryAvailable(tag, targetVersion)),
    [targetVersion],
  );
  const searchableRecords = useMemo((): PickerRecord[] => {
    if (category === 'tags') return mode === 'ingredient' ? availableTags : [];
    return category === 'blocks' ? availableBlocks : availableRegularItems;
  }, [availableBlocks, availableRegularItems, availableTags, category, mode]);
  const searchTerm = normalizedSearch(query);
  const filteredRecords = useMemo(
    () => searchableRecords
      .filter((record) => entryMatches(record, searchTerm))
      .sort((left, right) => getMinecraftCatalogEntryName(left, language).localeCompare(getMinecraftCatalogEntryName(right, language), language)),
    [language, searchTerm, searchableRecords],
  );
  const visibleRecords = filteredRecords.slice(0, visibleLimit);
  const manual = useMemo(() => validateManualValue(manualValue, mode, targetVersion), [manualValue, mode, targetVersion]);
  const selectedRecord = findMinecraftCatalogEntry(selectedValue);
  const selectedAvailable = Boolean(selectedRecord && isMinecraftCatalogEntryAvailable(selectedRecord, targetVersion));
  const finalValue = manual.value || (selectedAvailable ? selectedValue : '');
  const categoryLabel = category === 'blocks' ? 'Blöcke' : category === 'items' ? 'Items' : 'Tags';

  const submit = () => {
    if (!finalValue) return;
    onSelect(finalValue);
    onClose();
  };

  const chooseCategory = (next: PickerCategory) => {
    setCategory(next);
    setVisibleLimit(120);
    setSelectedValue('');
    setManualValue('');
  };

  return (
    <Modal
      open={open}
      size="lg"
      hasScrollingContent
      modalLabel={`Minecraft Java ${targetVersion} · ${availableBlocks.length.toLocaleString('de-DE')} Blöcke`}
      modalHeading={mode === 'result' ? 'Ergebnis auswählen' : 'Zutat auswählen'}
      primaryButtonText={mode === 'result' ? 'Ergebnis übernehmen' : 'Zutat übernehmen'}
      primaryButtonDisabled={!finalValue}
      secondaryButtonText="Abbrechen"
      selectorPrimaryFocus="#minecraft-item-picker-search"
      shouldSubmitOnEnter={false}
      onRequestSubmit={(event) => { event.preventDefault(); submit(); }}
      onRequestClose={onClose}
      onSecondarySubmit={onClose}
    >
      <div className="minecraft-picker-content">
        <p className="minecraft-picker-intro">
          Suche mit deutschem oder englischem Namen oder Minecraft-ID. Die Auswahl wird nach Minecraft {targetVersion} gefiltert; eigene Mod-IDs kannst du unten eingeben. Der Katalogstand ist {MINECRAFT_PICKER_CATALOG.sourceVersion}.
        </p>

        <div className="minecraft-picker-language-row">
          <span>Itemnamen</span>
          <div className="minecraft-picker-language-switch" role="group" aria-label="Sprache der Itemnamen">
            <button type="button" aria-pressed={language === 'de'} className={language === 'de' ? 'minecraft-picker-language-option minecraft-picker-language-option--active' : 'minecraft-picker-language-option'} onClick={() => onLanguageChange('de')}>Deutsch</button>
            <button type="button" aria-pressed={language === 'en'} className={language === 'en' ? 'minecraft-picker-language-option minecraft-picker-language-option--active' : 'minecraft-picker-language-option'} onClick={() => onLanguageChange('en')}>English</button>
          </div>
        </div>

        <TextInput
          id="minecraft-item-picker-search"
          labelText="Minecraft-Blöcke, Items oder Tags durchsuchen"
          placeholder="z. B. Birkenholzbretter, Bienenwabe, minecraft:stone …"
          value={query}
          onChange={(event) => { setQuery(event.target.value); setVisibleLimit(120); }}
          autoComplete="off"
        />

        <div className="minecraft-picker-tabs" role="tablist" aria-label="Minecraft-Inhaltstyp">
          <button type="button" role="tab" aria-selected={category === 'blocks'} className={category === 'blocks' ? 'minecraft-picker-tab minecraft-picker-tab--active' : 'minecraft-picker-tab'} onClick={() => chooseCategory('blocks')}>
            Blöcke <span>{availableBlocks.length.toLocaleString('de-DE')}</span>
          </button>
          <button type="button" role="tab" aria-selected={category === 'items'} className={category === 'items' ? 'minecraft-picker-tab minecraft-picker-tab--active' : 'minecraft-picker-tab'} onClick={() => chooseCategory('items')}>
            Items <span>{availableRegularItems.length.toLocaleString('de-DE')}</span>
          </button>
          {mode === 'ingredient' && <button type="button" role="tab" aria-selected={category === 'tags'} className={category === 'tags' ? 'minecraft-picker-tab minecraft-picker-tab--active' : 'minecraft-picker-tab'} onClick={() => chooseCategory('tags')}>
            Item-Tags <span>{availableTags.length.toLocaleString('de-DE')}</span>
          </button>}
        </div>

        <div className="minecraft-picker-results-heading" aria-live="polite">
          <strong>{filteredRecords.length.toLocaleString('de-DE')} {categoryLabel.toLocaleLowerCase('de-DE')} gefunden</strong>
          {selectedValue && selectedAvailable && <span>Ausgewählt: {getMinecraftCatalogEntryName(findMinecraftCatalogEntry(selectedValue), language) || selectedValue}</span>}
        </div>

        {visibleRecords.length ? <div className="minecraft-picker-grid" role="listbox" aria-label={`${categoryLabel} aus Minecraft ${targetVersion}`}>
          {visibleRecords.map((record) => {
            const selected = selectedValue === record.id && !manualValue;
            return (
              <button
                key={record.id}
                type="button"
                role="option"
                aria-selected={selected}
                className={`minecraft-picker-option${selected ? ' minecraft-picker-option--selected' : ''}`}
                onClick={() => { setSelectedValue(record.id); setManualValue(''); }}
              >
                <MinecraftItemIcon value={record.id} size="large" />
                <span className="minecraft-picker-option-copy">
                  <strong>{getMinecraftCatalogEntryName(record, language)}</strong>
                  <code>{record.id}</code>
                </span>
                <span className={`minecraft-picker-type${isItem(record) ? ` minecraft-picker-type--${record.type}` : ' minecraft-picker-type--tag'}`}>
                  {isItem(record) ? (record.type === 'block' ? 'Block' : 'Item') : 'Tag'}
                </span>
              </button>
            );
          })}
        </div> : <div className="minecraft-picker-empty">
          <strong>{catalogVersionUnsupported ? `Der Vanilla-Katalog deckt Minecraft ${targetVersion} nicht ab.` : `Keine passenden ${categoryLabel.toLocaleLowerCase('de-DE')} gefunden.`}</strong>
          <span>{catalogVersionUnsupported ? `Die verfügbaren Vanilla-Daten reichen bis Minecraft ${MINECRAFT_PICKER_CATALOG.sourceVersion}. Eigene Mod-IDs kannst du weiterhin eingeben.` : 'Prüfe die Schreibweise oder gib eine eigene ID bzw. einen eigenen Tag unten ein.'}</span>
        </div>}

        {filteredRecords.length > visibleRecords.length && <div className="minecraft-picker-more">
          <span>Zeige {visibleRecords.length.toLocaleString('de-DE')} von {filteredRecords.length.toLocaleString('de-DE')} Treffern.</span>
          <Button kind="tertiary" size="sm" onClick={() => setVisibleLimit((limit) => limit + 120)}>Weitere anzeigen</Button>
        </div>}

        <div className="minecraft-picker-custom">
          <TextInput
            id="minecraft-item-picker-custom"
            labelText={mode === 'result' ? 'Eigene Ergebnis-ID' : 'Eigene Item-ID oder Item-Tag'}
            helperText={mode === 'result' ? 'z. B. minecraft:beehive oder modid:custom_block' : 'z. B. minecraft:birch_planks, #minecraft:planks oder modid:custom_item'}
            value={manualValue}
            invalid={Boolean(manual.error)}
            invalidText={manual.error || undefined}
            onChange={(event) => { setManualValue(event.target.value); setSelectedValue(''); }}
            autoComplete="off"
          />
          {mode === 'ingredient' && currentValue && <Button kind="danger--ghost" size="sm" onClick={() => { onSelect(''); onClose(); }}>Feld leeren</Button>}
        </div>

        <p className="minecraft-picker-source-note">
          Enthalten sind {MINECRAFT_PICKER_CATALOG.counts.blockItems.toLocaleString('de-DE')} Vanilla-Block-Items und {MINECRAFT_PICKER_CATALOG.counts.itemsOnly.toLocaleString('de-DE')} weitere Items aus Minecraft Java {MINECRAFT_PICKER_CATALOG.sourceVersion}. Blöcke ohne eigenes Inventar-Item können nicht als Crafting-Zutat eingesetzt werden. Der Verfügbarkeitsfilter beruht auf {MINECRAFT_PICKER_CATALOG.availabilitySnapshots.length} versionsbezogenen Registry-Ständen von {MINECRAFT_PICKER_CATALOG.availabilitySnapshots[0]} bis {MINECRAFT_PICKER_CATALOG.availabilitySnapshots.at(-1)}; Versionen ohne eigenen Snapshot können abweichen.
        </p>
      </div>
    </Modal>
  );
}
