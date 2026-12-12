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

function formatCount(value: number, language: MinecraftPickerLanguage): string {
  return value.toLocaleString(language === 'de' ? 'de-DE' : 'en-US');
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
  const categoryLabel = category === 'blocks' ? 'Blöcke' : category === 'items' ? 'Gegenstände' : 'Gruppen';
  const categoryHelp = category === 'blocks'
    ? 'Hier stehen Blöcke, die man als Item im Inventar haben kann – zum Beispiel Stein, Bretter oder einen Bienenstock. Luft, Feuer, Wasser und manche Blockzustände haben kein eigenes Item und können deshalb nicht als Crafting-Zutat gewählt werden.'
    : category === 'items'
      ? 'Gegenstände sind zum Beispiel Werkzeuge, Essen und Materialien, die nicht als Block platziert werden.'
      : 'Eine Gruppe (Minecraft-Tag) steht für mehrere passende Items. #minecraft:planks lässt zum Beispiel alle Holzbretter zu.';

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
      modalLabel={`Minecraft Java ${targetVersion} · ${formatCount(availableBlocks.length, language)} Block-Items`}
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
          {mode === 'ingredient' ? 'Wähle ein Item für ein Feld im Crafting-Raster.' : 'Wähle das Item, das dein Rezept herstellt.'} Suche nach deutschem oder englischem Namen oder nach einer Minecraft-ID. Die Liste ist auf Minecraft {targetVersion} gefiltert; neuere Items werden ausgeblendet.
        </p>

        <div className="minecraft-picker-language-row">
          <span>Namen anzeigen in</span>
          <div className="minecraft-picker-language-switch" role="group" aria-label="Sprache der Itemnamen">
            <button type="button" aria-pressed={language === 'de'} className={language === 'de' ? 'minecraft-picker-language-option minecraft-picker-language-option--active' : 'minecraft-picker-language-option'} onClick={() => onLanguageChange('de')}>Deutsch</button>
            <button type="button" aria-pressed={language === 'en'} className={language === 'en' ? 'minecraft-picker-language-option minecraft-picker-language-option--active' : 'minecraft-picker-language-option'} onClick={() => onLanguageChange('en')}>English</button>
          </div>
        </div>

        <TextInput
          id="minecraft-item-picker-search"
          labelText="Minecraft-Namen, IDs oder Gruppen suchen"
          placeholder="z. B. Eichenholzbretter, Oak Planks oder minecraft:oak_planks"
          value={query}
          onChange={(event) => { setQuery(event.target.value); setVisibleLimit(120); }}
          autoComplete="off"
        />

        <div className="minecraft-picker-tabs" role="tablist" aria-label="Minecraft-Inhaltstyp">
          <button type="button" role="tab" aria-selected={category === 'blocks'} className={category === 'blocks' ? 'minecraft-picker-tab minecraft-picker-tab--active' : 'minecraft-picker-tab'} onClick={() => chooseCategory('blocks')}>
            Blöcke <span>{formatCount(availableBlocks.length, language)}</span>
          </button>
          <button type="button" role="tab" aria-selected={category === 'items'} className={category === 'items' ? 'minecraft-picker-tab minecraft-picker-tab--active' : 'minecraft-picker-tab'} onClick={() => chooseCategory('items')}>
            Gegenstände <span>{formatCount(availableRegularItems.length, language)}</span>
          </button>
          {mode === 'ingredient' && <button type="button" role="tab" aria-selected={category === 'tags'} className={category === 'tags' ? 'minecraft-picker-tab minecraft-picker-tab--active' : 'minecraft-picker-tab'} onClick={() => chooseCategory('tags')}>
            Gruppen <span>{formatCount(availableTags.length, language)}</span>
          </button>}
        </div>

        <div className="minecraft-picker-category-help" aria-live="polite">
          {categoryHelp}
        </div>

        <div className="minecraft-picker-results-heading" aria-live="polite">
          <strong>{formatCount(filteredRecords.length, language)} {categoryLabel.toLocaleLowerCase(language === 'de' ? 'de-DE' : 'en-US')} gefunden</strong>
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
                  {isItem(record) ? (record.type === 'block' ? 'Block' : 'Gegenstand') : 'Gruppe'}
                </span>
              </button>
            );
          })}
        </div> : <div className="minecraft-picker-empty">
          <strong>{catalogVersionUnsupported ? `Der Vanilla-Katalog deckt Minecraft ${targetVersion} nicht ab.` : `Keine passenden ${categoryLabel.toLocaleLowerCase('de-DE')} gefunden.`}</strong>
          <span>{catalogVersionUnsupported ? `Die verfügbaren Vanilla-Daten reichen bis Minecraft ${MINECRAFT_PICKER_CATALOG.sourceVersion}. Eigene Mod-IDs kannst du weiterhin eingeben.` : 'Prüfe die Schreibweise oder gib eine eigene ID bzw. einen eigenen Tag unten ein.'}</span>
        </div>}

        {filteredRecords.length > visibleRecords.length && <div className="minecraft-picker-more">
          <span>{formatCount(visibleRecords.length, language)} von {formatCount(filteredRecords.length, language)} Treffern angezeigt. Die restlichen Items sind nicht verschwunden – lade sie nach oder suche gezielt.</span>
          <Button kind="tertiary" size="sm" onClick={() => setVisibleLimit((limit) => limit + 120)}>
            Weitere {formatCount(Math.min(120, filteredRecords.length - visibleRecords.length), language)} anzeigen
          </Button>
        </div>}

        <div className="minecraft-picker-custom">
          <TextInput
            id="minecraft-item-picker-custom"
            labelText={mode === 'result' ? 'Item-ID manuell eingeben' : 'Item-ID oder Gruppe manuell eingeben'}
            helperText={mode === 'result' ? 'Für ein Mod-Item: modname:itemname. Vanilla-Items kannst du oben suchen.' : 'Für ein Mod-Item: modname:itemname. Eine Gruppe beginnt mit #, z. B. #minecraft:planks.'}
            value={manualValue}
            invalid={Boolean(manual.error)}
            invalidText={manual.error || undefined}
            onChange={(event) => { setManualValue(event.target.value); setSelectedValue(''); }}
            autoComplete="off"
          />
          {mode === 'ingredient' && currentValue && <Button kind="danger--ghost" size="sm" onClick={() => { onSelect(''); onClose(); }}>Feld leeren</Button>}
        </div>

        <p className="minecraft-picker-source-note">
          Vanilla-Datenstand: Minecraft Java {MINECRAFT_PICKER_CATALOG.sourceVersion}. Der Katalog enthält {formatCount(MINECRAFT_PICKER_CATALOG.counts.blockItems, language)} Block-Items und {formatCount(MINECRAFT_PICKER_CATALOG.counts.itemsOnly, language)} weitere Items; {formatCount(MINECRAFT_PICKER_CATALOG.counts.blocksWithoutItem, language)} Blocktypen oder Zustände ohne Inventar-Item können nicht als Zutat verwendet werden. Die Liste passt sich Minecraft {targetVersion} an; bei Zwischenversionen kann die Verfügbarkeit einzelner Items abweichen.
        </p>
      </div>
    </Modal>
  );
}
