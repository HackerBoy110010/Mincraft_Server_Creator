import { useEffect, useMemo, useRef, useState } from 'react';
import { sha256 } from '@noble/hashes/sha2.js';
import { Button, InlineNotification, Select, SelectItem, Tag, TextInput, Tile } from '@carbon/react';
import { Add, Download, Save } from '@carbon/icons-react';
import { MinecraftItemIcon, MinecraftItemPickerModal } from './MinecraftItemPicker';
import { findMinecraftCatalogEntry, getMinecraftCatalogEntryName, validateMinecraftCatalogRecipes } from './minecraft-item-catalog.mjs';
import type { MinecraftPickerLanguage } from './minecraft-item-catalog.mjs';
import type { DatapackFile, RecipeDraft } from './datapack-builder.mjs';
import {
  buildDatapackFiles,
  buildRecipeDocument,
  createZip,
  defaultPackFormat,
  normalizeResourceIdentifier,
  recipeSchemaForVersion,
  validatePackName,
} from './datapack-builder.mjs';

type ItemPickerTarget = { mode: 'ingredient'; ingredientIndex: number } | { mode: 'result' };

type ServerSnapshot = {
  profile: { minecraft_version: string };
  server: { state: 'running' | 'stopped' | 'starting' | 'stopping' | 'failed' | 'unknown' };
  world_name: string;
};
type Notice = { kind: 'info' | 'success' | 'warning' | 'error'; title: string; subtitle?: string };
type RecipeDraftWithKey = RecipeDraft & { key: string };
type InstallEntry = { name: string; kind: string };

const GRID_SIZE = 9;
const CHUNK_BYTES = 192 * 1024;
const FULL_BEEHIVE_GRID = [
  '#minecraft:flowers', '#minecraft:flowers', '#minecraft:flowers',
  '#minecraft:flowers', 'minecraft:honeycomb', '#minecraft:flowers',
  '#minecraft:planks', '#minecraft:planks', '#minecraft:planks',
];

function bridgeCall<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!window.mcsc) return Promise.reject(new Error('Diese Funktion ist nur in der installierten MCSC-Desktop-App verfügbar.'));
  return window.mcsc.request<T>(method, params);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Die Anfrage konnte nicht abgeschlossen werden.';
}

function newBeehiveRecipe(key: string, version: string, id = 'voller_bienenstock', resultId = 'minecraft:beehive'): RecipeDraftWithKey {
  const schema = recipeSchemaForVersion(version);
  return {
    key,
    id,
    type: 'shaped',
    ingredients: [...FULL_BEEHIVE_GRID],
    resultId,
    resultCount: 1,
    honeyLevel: schema.supportsItemComponents ? 5 : 0,
    beeCount: schema.supportsBeeContents ? 3 : 0,
  };
}

function newHoneycombBlockRecipe(key: string): RecipeDraftWithKey {
  return {
    key,
    id: 'honigwabenblock',
    type: 'shaped',
    ingredients: [
      'minecraft:honeycomb', 'minecraft:honeycomb', '',
      'minecraft:honeycomb', 'minecraft:honeycomb', '',
      '', '', '',
    ],
    resultId: 'minecraft:honeycomb_block',
    resultCount: 1,
    honeyLevel: 0,
    beeCount: 0,
  };
}

function newBlankRecipe(key: string, index: number): RecipeDraftWithKey {
  return {
    key,
    id: `rezept_${index}`,
    type: 'shaped',
    ingredients: Array(GRID_SIZE).fill(''),
    resultId: 'minecraft:beehive',
    resultCount: 1,
    honeyLevel: 0,
    beeCount: 0,
  };
}

function checksumHex(bytes: Uint8Array): string {
  return Array.from(sha256(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function downloadInBrowser(name: string, bytes: Uint8Array): void {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  const blob = new Blob([copy], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function safeWorldName(value: string): string {
  const name = value.trim();
  if (!name || name === '.' || name === '..' || /[\\/\x00-\x1f\x7f]/.test(name)) {
    throw new Error('Der Weltordnername ist kein sicherer einzelner Ordnername. Prüfe level-name in server.properties.');
  }
  return name;
}

async function listDirectory(path: string): Promise<InstallEntry[]> {
  const result = await bridgeCall<{ entries: InstallEntry[] }>('files.list', { path });
  return Array.isArray(result.entries) ? result.entries : [];
}

async function createLocalDownload(fileName: string, bytes: Uint8Array): Promise<{ saved: boolean; path?: string }> {
  if (!window.mcsc) {
    downloadInBrowser(fileName, bytes);
    return { saved: true };
  }
  const checksum = checksumHex(bytes);
  const transfer = await window.mcsc.beginLocalDownload(fileName, bytes.length, checksum);
  if (!transfer) return { saved: false };
  let offset = 0;
  try {
    while (offset < bytes.length) {
      const chunk = bytes.subarray(offset, Math.min(offset + CHUNK_BYTES, bytes.length));
      const result = await window.mcsc.writeLocalDownloadChunk(transfer.transfer_id, offset, bytesToBase64(chunk));
      if (result.received !== offset + chunk.length) throw new Error('Der lokale ZIP-Download wurde nicht vollständig geschrieben.');
      offset = result.received;
    }
    const saved = await window.mcsc.finishLocalDownload(transfer.transfer_id, checksum);
    return { saved: saved.saved, path: saved.path };
  } catch (error) {
    try { await window.mcsc.cancelLocalDownload(transfer.transfer_id); } catch { /* Ignore cleanup errors. */ }
    throw error;
  }
}

function validateWorldNameWithoutThrow(value: string): boolean {
  try { safeWorldName(value); return true; }
  catch { return false; }
}

export function DatapackCreator({ connected, snapshot }: { connected: boolean; snapshot: ServerSnapshot | null }) {
  const profileVersion = snapshot?.profile.minecraft_version || '';
  const [targetVersion, setTargetVersion] = useState(profileVersion || '26.3');
  const [packFormat, setPackFormat] = useState(() => defaultPackFormat(profileVersion || '26.3'));
  const [packName, setPackName] = useState('bienen_rezepte');
  const [namespace, setNamespace] = useState('bienen');
  const [description, setDescription] = useState('Bienen-Rezepte vom MCSC Datapack-Creator');
  const [recipes, setRecipes] = useState<RecipeDraftWithKey[]>(() => [newBeehiveRecipe('recipe-1', profileVersion || '26.3')]);
  const [selectedRecipeKey, setSelectedRecipeKey] = useState('recipe-1');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<'download' | 'install' | ''>('');
  const [itemPicker, setItemPicker] = useState<ItemPickerTarget | null>(null);
  const [pickerLanguage, setPickerLanguage] = useState<MinecraftPickerLanguage>(() => {
    try { return window.localStorage.getItem('mcsc-minecraft-picker-language') === 'en' ? 'en' : 'de'; }
    catch { return 'de'; }
  });
  const [progress, setProgress] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(true);
  const sequence = useRef(1);
  const recipeEdited = useRef(false);
  const serverStopped = connected && snapshot?.server.state === 'stopped';
  const selectedRecipe = recipes.find((recipe) => recipe.key === selectedRecipeKey) || recipes[0];
  const safePackName = useMemo(() => {
    try { return validatePackName(packName); }
    catch { return null; }
  }, [packName]);
  const schema = useMemo(() => {
    try { return recipeSchemaForVersion(targetVersion); }
    catch { return null; }
  }, [targetVersion]);

  useEffect(() => {
    if (!profileVersion) return;
    setTargetVersion(profileVersion);
    setPackFormat(defaultPackFormat(profileVersion));
    if (!recipeEdited.current) setRecipes([newBeehiveRecipe('recipe-1', profileVersion)]);
  }, [profileVersion]);

  const buildState = useMemo((): { files: DatapackFile[] | null; error: string | null } => {
    try {
      validateMinecraftCatalogRecipes(recipes, targetVersion);
      return {
        files: buildDatapackFiles({ namespace, description, format: packFormat, version: targetVersion, recipes }),
        error: null,
      };
    } catch (error) {
      return { files: null, error: errorText(error) };
    }
  }, [description, namespace, packFormat, recipes, targetVersion]);

  const recipePreview = useMemo((): { path: string | null; json: string | null; error: string | null } => {
    if (!selectedRecipe) return { path: null, json: null, error: 'Füge ein Rezept hinzu.' };
    try {
      validateMinecraftCatalogRecipes([selectedRecipe], targetVersion);
      const namespaceValue = namespace.trim().toLowerCase();
      const built = buildRecipeDocument(selectedRecipe, targetVersion);
      const recipeFolder = schema?.recipeDirectory || 'recipe';
      return {
        path: `data/${namespaceValue}/${recipeFolder}/${built.id}.json`,
        json: JSON.stringify(built.document, null, 2),
        error: null,
      };
    } catch (error) {
      return { path: null, json: null, error: errorText(error) };
    }
  }, [namespace, schema, selectedRecipe, targetVersion]);

  const outputId = useMemo(() => {
    try { return normalizeResourceIdentifier(selectedRecipe?.resultId || ''); }
    catch { return ''; }
  }, [selectedRecipe?.resultId]);
  const isBeeOutput = outputId === 'minecraft:beehive' || outputId === 'minecraft:bee_nest';
  const hasBeeInput = (selectedRecipe?.ingredients || []).some((ingredient) => {
    try {
      const identifier = normalizeResourceIdentifier(ingredient, { allowTag: true });
      return identifier === 'minecraft:beehive' || identifier === 'minecraft:bee_nest';
    } catch {
      return false;
    }
  });
  const outputEntry = findMinecraftCatalogEntry(outputId);

  const updateSelectedRecipe = (update: Partial<RecipeDraftWithKey>) => {
    if (!selectedRecipe) return;
    recipeEdited.current = true;
    setRecipes((current) => current.map((recipe) => recipe.key === selectedRecipe.key ? { ...recipe, ...update } : recipe));
    setNotice(null);
  };

  const updateIngredient = (index: number, value: string) => {
    if (!selectedRecipe) return;
    const ingredients = [...selectedRecipe.ingredients];
    ingredients[index] = value;
    updateSelectedRecipe({ ingredients });
  };

  const updatePickerLanguage = (language: MinecraftPickerLanguage) => {
    setPickerLanguage(language);
    try { window.localStorage.setItem('mcsc-minecraft-picker-language', language); }
    catch { /* Keep the language switch working when storage is unavailable. */ }
  };

  const addRecipe = () => {
    sequence.current += 1;
    const key = `recipe-${sequence.current}`;
    const recipe = newBlankRecipe(key, sequence.current);
    recipeEdited.current = true;
    setRecipes((current) => [...current, recipe]);
    setSelectedRecipeKey(key);
    setNotice(null);
  };

  const applyPreset = (kind: 'full-beehive' | 'full-bee-nest' | 'honeycomb-block') => {
    if (!selectedRecipe) return;
    recipeEdited.current = true;
    let preset: RecipeDraftWithKey;
    if (kind === 'honeycomb-block') preset = newHoneycombBlockRecipe(selectedRecipe.key);
    else if (kind === 'full-bee-nest') preset = newBeehiveRecipe(selectedRecipe.key, targetVersion, 'volles_bienennest', 'minecraft:bee_nest');
    else preset = newBeehiveRecipe(selectedRecipe.key, targetVersion);
    setRecipes((current) => current.map((recipe) => recipe.key === selectedRecipe.key ? preset : recipe));
    setNotice({ kind: 'info', title: 'Vorlage geladen', subtitle: 'Du kannst Raster, Zutaten und Ergebnis weiter anpassen.' });
  };

  const removeSelectedRecipe = () => {
    if (!selectedRecipe || recipes.length <= 1) return;
    const remaining = recipes.filter((recipe) => recipe.key !== selectedRecipe.key);
    setRecipes(remaining);
    setSelectedRecipeKey(remaining[0].key);
    recipeEdited.current = true;
    setNotice(null);
  };

  const makeArchive = (): { bytes: Uint8Array; fileName: string } => {
    if (!buildState.files) throw new Error(buildState.error || 'Datapack konnte nicht erstellt werden.');
    const fileName = `${validatePackName(packName)}.zip`;
    return { bytes: createZip(buildState.files), fileName };
  };

  const downloadPack = async () => {
    setBusy('download');
    setProgress(0);
    try {
      const { bytes, fileName } = makeArchive();
      const result = await createLocalDownload(fileName, bytes);
      if (!result.saved) {
        setNotice({ kind: 'info', title: 'ZIP-Download abgebrochen', subtitle: 'Es wurde keine Datei gespeichert.' });
      } else {
        setNotice({ kind: 'success', title: 'Datapack-ZIP erstellt', subtitle: result.path ? `${result.path} · SHA-256 geprüft` : `${fileName} · direkt aus dem Rezept-Editor` });
      }
    } catch (error) {
      setNotice({ kind: 'error', title: 'Datapack konnte nicht exportiert werden', subtitle: errorText(error) });
    } finally {
      setBusy('');
    }
  };

  const installPack = async () => {
    if (!connected || !snapshot || !serverStopped || !window.mcsc) return;
    let worldName: string;
    let archive: { bytes: Uint8Array; fileName: string };
    try {
      worldName = safeWorldName(snapshot.world_name);
      archive = makeArchive();
    } catch (error) {
      setNotice({ kind: 'error', title: 'Datapack ist noch nicht installierbar', subtitle: errorText(error) });
      return;
    }
    const targetDirectory = `${worldName}/datapacks`;
    const targetPath = `${targetDirectory}/${archive.fileName}`;
    if (!window.confirm(`Datapack auf den Server laden?\n\nZiel: ${targetPath}\nMinecraft ${targetVersion}\n\nDer Server muss gestoppt sein. Eine vorhandene Datei wird vor dem Ersetzen gesichert. Der Server wird nicht automatisch gestartet oder neu geladen.`)) return;

    setBusy('install');
    setProgress(0);
    let uploadId = '';
    try {
      const rootEntries = await listDirectory('');
      const worldEntry = rootEntries.find((entry) => entry.name === worldName);
      if (worldEntry && worldEntry.kind !== 'directory') {
        throw new Error(`„${worldName}“ existiert im Serverordner, ist aber kein sicher verwendbarer Weltordner.`);
      }
      if (!worldEntry) await bridgeCall('files.mkdir', { path: worldName });

      const worldEntries = await listDirectory(worldName);
      const datapacksEntry = worldEntries.find((entry) => entry.name === 'datapacks');
      if (datapacksEntry && datapacksEntry.kind !== 'directory') {
        throw new Error(`„${targetDirectory}“ existiert, ist aber kein regulärer Ordner.`);
      }
      if (!datapacksEntry) await bridgeCall('files.mkdir', { path: targetDirectory });

      const datapackEntries = await listDirectory(targetDirectory);
      const existing = datapackEntries.find((entry) => entry.name === archive.fileName);
      if (existing && existing.kind !== 'file') throw new Error(`„${targetPath}“ ist keine reguläre Datei und kann nicht ersetzt werden.`);
      const overwrite = Boolean(existing);
      if (overwrite && !window.confirm(`„${targetPath}“ existiert bereits. Vor dem Ersetzen eine Sicherung erstellen und fortfahren?`)) {
        setNotice({ kind: 'info', title: 'Datapack-Installation abgebrochen', subtitle: 'Die vorhandene Datei blieb unverändert.' });
        return;
      }

      const checksum = checksumHex(archive.bytes);
      setProgress(0.1);
      const started = await bridgeCall<{ upload_id: string; chunk_bytes: number }>('files.upload.begin', {
        path: targetPath,
        size: archive.bytes.length,
        sha256: checksum,
        overwrite,
      });
      uploadId = started.upload_id;
      const chunkSize = Math.max(1, Math.min(CHUNK_BYTES, started.chunk_bytes || CHUNK_BYTES));
      let offset = 0;
      while (offset < archive.bytes.length) {
        const chunk = archive.bytes.subarray(offset, Math.min(offset + chunkSize, archive.bytes.length));
        const result = await bridgeCall<{ received: number }>('files.upload.chunk', {
          upload_id: uploadId,
          offset,
          data: bytesToBase64(chunk),
        });
        if (result.received !== offset + chunk.length) throw new Error('Der Server hat einen unvollständigen ZIP-Block bestätigt.');
        offset = result.received;
        setProgress(0.1 + 0.85 * (offset / Math.max(archive.bytes.length, 1)));
      }
      const uploaded = await bridgeCall<{ path: string; backup_path?: string | null }>('files.upload.finish', { upload_id: uploadId });
      uploadId = '';
      setProgress(1);
      setNotice({
        kind: 'success',
        title: 'Datapack sicher auf dem Server installiert',
        subtitle: `${uploaded.path}${uploaded.backup_path ? ` · Vorherige Datei gesichert: ${uploaded.backup_path}` : ''}. Danach den Server starten und in Minecraft /reload ausführen.`,
      });
    } catch (error) {
      if (uploadId) {
        try { await bridgeCall('files.upload.cancel', { upload_id: uploadId }); } catch { /* The SSH session may already be closed. */ }
      }
      setNotice({ kind: 'error', title: 'Datapack-Installation fehlgeschlagen', subtitle: errorText(error) });
    } finally {
      setBusy('');
    }
  };

  const canInstall = Boolean(connected && snapshot && serverStopped && window.mcsc && buildState.files && validateWorldNameWithoutThrow(snapshot.world_name));
  const busyLabel = busy === 'download' ? 'ZIP wird erstellt …' : busy === 'install' ? `Upload wird geprüft … ${Math.round(progress * 100)}%` : '';

  return (
    <>
      <div className="page-heading">
        <div>
          <p className="eyebrow">DATAPACK-BAUKASTEN</p>
          <h1>Rezept-Creator</h1>
          <p className="page-lede">Crafting-Rezepte im 3×3-Raster bauen, als Java-Datapack herunterladen oder direkt in die Welt hochladen.</p>
        </div>
        <div className="datapack-heading-tags">
          <Tag type="purple">Java Edition</Tag>
          <Tag type={snapshot ? 'green' : 'cool-gray'}>{snapshot ? `Minecraft ${profileVersion}` : `Vorlage für ${targetVersion}`}</Tag>
        </div>
      </div>

      {notice && <InlineNotification kind={notice.kind} lowContrast hideCloseButton title={notice.title} subtitle={notice.subtitle} />}
      {!connected && <InlineNotification kind="info" lowContrast hideCloseButton title="Creator ist offline nutzbar" subtitle="Du kannst ZIP-Dateien lokal erstellen. Für die direkte Installation verbinde dich mit dem Zielserver; die Minecraft-Version wird dann automatisch übernommen." />}
      {connected && snapshot && !serverStopped && <InlineNotification kind="warning" lowContrast hideCloseButton title="Server zum Installieren stoppen" subtitle="Das ZIP kann lokal exportiert werden. Der Upload in die Welt ist nur bei sicher gestopptem systemd-Dienst möglich." />}
      {connected && snapshot && serverStopped && !validateWorldNameWithoutThrow(snapshot.world_name) && <InlineNotification kind="warning" lowContrast hideCloseButton title="Weltordnername prüfen" subtitle="Der ausgewählte level-name ist kein sicherer einzelner Ordnername. Passe ihn in server.properties an, bevor du direkt installierst." />}

      <div className="datapack-workspace">
        <Tile className="section-tile datapack-editor-tile">
          <div className="section-title-row">
            <div><p className="eyebrow">DATAPACK-DETAILS</p><h2>Pack und Zielversion</h2></div>
            <Tag type={buildState.files ? 'green' : 'red'}>{buildState.files ? `${recipes.length} Rezept${recipes.length === 1 ? '' : 'e'} bereit` : 'Eingaben prüfen'}</Tag>
          </div>
          <div className="datapack-settings-grid">
            <TextInput id="datapack-name" labelText="ZIP-Dateiname" helperText="Kleinbuchstaben, Zahlen, Punkt, _ und -" value={packName} onChange={(event) => setPackName(event.target.value)} autoComplete="off" />
            <TextInput id="datapack-namespace" labelText="Namespace" helperText="Wird Teil der Rezept-ID, z. B. bienen:voller_bienenstock" value={namespace} onChange={(event) => setNamespace(event.target.value)} autoComplete="off" />
            <TextInput id="datapack-version" labelText="Minecraft Java-Version" helperText={snapshot ? 'Aus dem verbundenen MCSC-Profil übernommen.' : 'Offline-Vorlage; beim Verbinden wird die Profilversion übernommen.'} value={targetVersion} disabled={Boolean(snapshot)} onChange={(event) => { setTargetVersion(event.target.value); setPackFormat(defaultPackFormat(event.target.value)); }} autoComplete="off" />
            <TextInput id="datapack-format" labelText="Datenpack-Format" helperText={schema?.modernPackMetadata ? 'Ab 1.21.9: Bereichsformat, z. B. 121.0 für Minecraft 26.3.' : 'Formatnummer aus der Zielversion; bei unbekannten Versionen manuell eintragen.'} value={packFormat} onChange={(event) => setPackFormat(event.target.value)} autoComplete="off" />
            <TextInput id="datapack-description" labelText="Beschreibung im Spiel" maxLength={256} value={description} onChange={(event) => setDescription(event.target.value)} autoComplete="off" />
          </div>
          <p className="datapack-security-note">Das Pack wird versionsgerecht aufgebaut: Rezept-Ordner, Zutatenformat, Ergebnis-ID und pack.mcmeta richten sich nach der gewählten Minecraft-Version.</p>

          <div className="section-title-row datapack-recipes-heading">
            <div><p className="eyebrow">REZEPTLISTE</p><h2>{recipes.length} Rezept{recipes.length === 1 ? '' : 'e'}</h2></div>
            <Button kind="ghost" size="sm" renderIcon={Add} disabled={Boolean(busy)} onClick={addRecipe}>Rezept hinzufügen</Button>
          </div>
          <div className="datapack-recipe-list">
            {recipes.map((recipe, index) => (
              <button
                className={`datapack-recipe-tab${recipe.key === selectedRecipe?.key ? ' datapack-recipe-tab--active' : ''}`}
                key={recipe.key}
                type="button"
                onClick={() => setSelectedRecipeKey(recipe.key)}
                aria-pressed={recipe.key === selectedRecipe?.key}
              >
                <span>{String(index + 1).padStart(2, '0')}</span>
                <strong>{recipe.id || 'Unbenanntes Rezept'}</strong>
                <small>{recipe.resultId || 'Kein Ergebnis'}</small>
              </button>
            ))}
          </div>

          {selectedRecipe && <>
            <div className="datapack-recipe-fields">
              <TextInput id="datapack-recipe-id" labelText="Rezept-ID" helperText={`Im Spiel: ${namespace || 'namespace'}:${selectedRecipe.id || 'rezept'}`} value={selectedRecipe.id} onChange={(event) => updateSelectedRecipe({ id: event.target.value })} autoComplete="off" />
              <Select id="datapack-recipe-type" labelText="Crafting-Art" value={selectedRecipe.type} onChange={(event) => updateSelectedRecipe({ type: event.target.value as RecipeDraft['type'] })}>
                <SelectItem value="shaped" text="Geformt · Reihenfolge zählt" />
                <SelectItem value="shapeless" text="Formlos · Reihenfolge egal" />
              </Select>
              <div className="datapack-result-field">
                <span id="datapack-result-label">Ergebnis-Item</span>
                <button type="button" className="datapack-result-select" aria-labelledby="datapack-result-label" onClick={() => setItemPicker({ mode: 'result' })} disabled={Boolean(busy)}>
                  <MinecraftItemIcon value={outputId || selectedRecipe.resultId} size="medium" />
                  <span className="datapack-result-select-copy">
                    <strong>{getMinecraftCatalogEntryName(outputEntry, pickerLanguage) || (outputId ? outputId : 'Item auswählen')}</strong>
                    <small>{outputId || 'Minecraft-ID oder eigene Mod-ID'}</small>
                  </span>
                </button>
                <small>Minecraft-Item aus der Bildauswahl oder eigene Mod-ID.</small>
              </div>
              <TextInput id="datapack-result-count" labelText="Menge im Ergebnis" helperText="Wie viele Items gibt das Rezept aus? (1–64)" type="number" min={1} max={64} step={1} value={String(selectedRecipe.resultCount)} onChange={(event) => updateSelectedRecipe({ resultCount: Number(event.target.value) })} />
            </div>

            <div className="datapack-presets" aria-label="Schnellvorlagen">
              <span>Schnellvorlage:</span>
              <Button kind="tertiary" size="sm" disabled={Boolean(busy)} onClick={() => applyPreset('full-beehive')}>Volles Bienenhaus</Button>
              <Button kind="tertiary" size="sm" disabled={Boolean(busy)} onClick={() => applyPreset('full-bee-nest')}>Volles Bienennest</Button>
              <Button kind="ghost" size="sm" disabled={Boolean(busy)} onClick={() => applyPreset('honeycomb-block')}>Honigwabenblock</Button>
            </div>

            <div className="crafting-editor">
              <div className="crafting-grid-wrap">
                <div className="crafting-grid-heading"><div><h3>Crafting-Raster</h3><p>{selectedRecipe.type === 'shaped' ? 'Leere Außenfelder werden automatisch abgeschnitten.' : 'Die Reihenfolge der Zutaten ist beim Crafting egal.'}</p></div><Tag type="cool-gray">3 × 3</Tag></div>
                <div className={`crafting-grid${selectedRecipe.type === 'shapeless' ? ' crafting-grid--shapeless' : ''}`}>
                  {Array.from({ length: GRID_SIZE }, (_, index) => {
                    const ingredient = selectedRecipe.ingredients[index] || '';
                    const entry = findMinecraftCatalogEntry(ingredient);
                    return (
                      <div className="crafting-cell-shell" key={`${selectedRecipe.key}-${index}`}>
                        <button
                          type="button"
                          className={`crafting-cell${ingredient ? '' : ' crafting-cell--empty'}`}
                          aria-label={`Zutat, Feld ${index + 1}: ${ingredient || 'leer'}, Minecraft-Item auswählen`}
                          onClick={() => setItemPicker({ mode: 'ingredient', ingredientIndex: index })}
                          disabled={Boolean(busy)}
                        >
                          <MinecraftItemIcon value={ingredient} size="medium" />
                          <span className="crafting-cell-copy">
                            <strong>{getMinecraftCatalogEntryName(entry, pickerLanguage) || (ingredient || 'Auswählen')}</strong>
                            <small>{ingredient || 'Item oder Tag'}</small>
                          </span>
                        </button>
                        {ingredient && <button
                          type="button"
                          className="crafting-cell-clear"
                          aria-label={`Zutat in Feld ${index + 1} entfernen`}
                          title="Zutat entfernen"
                          disabled={Boolean(busy)}
                          onClick={() => updateIngredient(index, '')}
                        >×</button>}
                      </div>
                    );
                  })}
                </div>
                <p className="datapack-grid-help">Wähle ein einzelnes Item oder eine Gruppe wie <code>#minecraft:planks</code>, wenn mehrere Varianten passen sollen. Bei IDs ohne Namespace ergänzt MCSC automatisch <code>minecraft:</code>.</p>
                {hasBeeInput && <div className="datapack-input-data-note" role="note">
                  <strong>Hinweis zur Bienenstock-Zutat</strong>
                  <span>Ein normales Minecraft-Datapack kann bei Zutaten nur Item-ID oder Gruppe (Tag) prüfen. Ein leerer Bienenstock und einer mit Bienen oder Honig zählen deshalb als dasselbe Item. Für solche Bedingungen am Eingang brauchst du ein Server-Plugin oder einen Mod. Wenn das Ergebnis ein Bienenstock oder Bienennest ist, lassen sich Bienen und Honig im Abschnitt darunter einstellen.</span>
                </div>}
              </div>
              <div className="crafting-arrow" aria-hidden="true">→</div>
              <div className="crafting-result-preview">
                <p className="eyebrow">ERGEBNIS</p>
                <div className="result-item-icon"><MinecraftItemIcon value={outputId || selectedRecipe.resultId} size="hero" /></div>
                <strong>{getMinecraftCatalogEntryName(outputEntry, pickerLanguage) || outputId || 'Item-ID eingeben'}</strong>
                <small>{outputId}</small>
                <span>× {selectedRecipe.resultCount || 0}</span>
                {isBeeOutput && <div className="result-bee-meta"><span>Honig: {selectedRecipe.honeyLevel ?? 0}/5</span><span>Bienen: {selectedRecipe.beeCount ?? 0}/3</span></div>}
              </div>
            </div>

            {isBeeOutput && <div className="datapack-bee-settings">
              <div><p className="eyebrow">BIENEN-ERGEBNIS</p><h3>Was steckt im fertigen Nest?</h3><p>Das Ergebnis kann beim Platzieren schon Honig und lebende Bienen enthalten.</p></div>
              <div className="datapack-bee-controls">
                <Select id="datapack-honey-level" labelText="Honigstand beim Platzieren" value={String(selectedRecipe.honeyLevel ?? 0)} disabled={!schema?.supportsItemComponents || Boolean(busy)} onChange={(event) => updateSelectedRecipe({ honeyLevel: Number(event.target.value) })}>
                  {Array.from({ length: 6 }, (_, level) => <SelectItem key={level} value={String(level)} text={`${level} / 5${level === 5 ? ' · voll' : ''}`} />)}
                </Select>
                <Select id="datapack-bee-count" labelText="Bienen im Nest" value={String(selectedRecipe.beeCount ?? 0)} disabled={!schema?.supportsBeeContents || Boolean(busy)} onChange={(event) => updateSelectedRecipe({ beeCount: Number(event.target.value) })}>
                  {Array.from({ length: 4 }, (_, count) => <SelectItem key={count} value={String(count)} text={`${count}${count === 3 ? ' · voll' : ''}`} />)}
                </Select>
              </div>
              {!schema?.supportsItemComponents && <InlineNotification kind="warning" lowContrast hideCloseButton title="Voller Bienenstock nicht unterstützt" subtitle="Honig- und Bienen-Komponenten im Crafting-Ergebnis benötigen Minecraft 1.20.5 oder neuer." />}
              {schema?.supportsItemComponents && !schema.supportsBeeContents && <InlineNotification kind="info" lowContrast hideCloseButton title="Nur Honigstand verfügbar" subtitle="Bienen im Ergebnis-Item werden ab Minecraft 1.21.2 unterstützt. Der Honigstand kann bereits gesetzt werden." />}
            </div>}

            {recipes.length > 1 && <div className="datapack-remove-recipe"><Button kind="danger--ghost" size="sm" disabled={Boolean(busy)} onClick={removeSelectedRecipe}>Ausgewähltes Rezept entfernen</Button></div>}
          </>}
        </Tile>

        <Tile className="section-tile datapack-output-tile">
          <div className="section-title-row"><div><p className="eyebrow">VORSCHAU &amp; EXPORT</p><h2>Datapack bauen</h2></div><Tag type={schema?.recipeDirectory === 'recipe' ? 'green' : 'blue'}>{schema?.recipeDirectory === 'recipe' ? '1.21+' : 'Legacy-Pfad'}</Tag></div>
          <div className="datapack-output-summary">
            <div><span>ZIP</span><strong>{safePackName ? `${safePackName}.zip` : 'Dateiname prüfen'}</strong></div>
            <div><span>Zielwelt</span><strong>{snapshot?.world_name || 'beim Server-Upload'}</strong></div>
            <div><span>JSON-Dateien</span><strong>{recipes.length} Rezept{recipes.length === 1 ? '' : 'e'}</strong></div>
          </div>
          {recipePreview.path && <p className="datapack-file-path"><span>Beispielpfad</span><code>{recipePreview.path}</code></p>}
          {buildState.error && <InlineNotification kind="error" lowContrast hideCloseButton title="Datapack noch nicht bereit" subtitle={buildState.error} />}
          {recipePreview.error && !buildState.error && <InlineNotification kind="info" lowContrast hideCloseButton title="Rezept-Vorschau" subtitle={recipePreview.error} />}
          <div className="datapack-preview-heading"><h3>Rezept-JSON</h3><Button kind="ghost" size="sm" onClick={() => setPreviewOpen((open) => !open)}>{previewOpen ? 'Vorschau ausblenden' : 'Vorschau anzeigen'}</Button></div>
          {previewOpen && <pre className="datapack-json-preview" aria-label="JSON-Vorschau des ausgewählten Rezepts">{recipePreview.json || '// Sobald die Zutaten gültig sind, erscheint hier das Minecraft-Rezept-JSON.'}</pre>}
          {busy === 'install' && <div className="datapack-progress"><label htmlFor="datapack-upload-progress">{busyLabel}</label><progress id="datapack-upload-progress" max={1} value={progress} /></div>}
          <div className="datapack-export-actions">
            <Button kind="primary" renderIcon={Download} disabled={!buildState.files || Boolean(busy)} onClick={() => void downloadPack()}>{busy === 'download' ? 'Erstellt …' : 'ZIP herunterladen'}</Button>
            <Button kind="tertiary" renderIcon={Save} disabled={!canInstall || Boolean(busy)} onClick={() => void installPack()}>{busy === 'install' ? 'Installiert …' : 'Direkt auf Server installieren'}</Button>
          </div>
          <p className="datapack-install-note">Direktinstallation braucht eine SSH-Verbindung und einen gestoppten Server. Vorhandene ZIPs werden nur nach Bestätigung und mit Sicherung ersetzt. Danach den Server starten und <code>/reload</code> ausführen.</p>
        </Tile>
      </div>
      {itemPicker && selectedRecipe && <MinecraftItemPickerModal
        open
        mode={itemPicker.mode}
        targetVersion={targetVersion}
        currentValue={itemPicker.mode === 'ingredient' ? selectedRecipe.ingredients[itemPicker.ingredientIndex] || '' : selectedRecipe.resultId}
        language={pickerLanguage}
        onLanguageChange={updatePickerLanguage}
        onSelect={(value) => {
          if (itemPicker.mode === 'ingredient') updateIngredient(itemPicker.ingredientIndex, value);
          else updateSelectedRecipe({ resultId: value });
          setItemPicker(null);
        }}
        onClose={() => setItemPicker(null)}
      />}
    </>
  );
}
