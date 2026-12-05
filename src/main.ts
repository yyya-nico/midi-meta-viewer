import './style.scss'
import JSZip from 'jszip';

import { htmlspecialchars } from './utils';

const initialTitle = document.title;
const tabletWidth = 768;
const isSmartphoneMedia = window.matchMedia(`(width < ${tabletWidth}px)`);
const isSmartphone = () => isSmartphoneMedia.matches;

const back = document.getElementById('back') as HTMLButtonElement;
const songNameDiv = document.querySelector('.song-name') as HTMLDivElement;
const sub = document.querySelector('.sub') as HTMLDivElement;
const fileInput = document.getElementById('file-input') as HTMLInputElement;
const fileInputText = document.querySelector('.file-input-text') as HTMLSpanElement;
const downloadAllButton = document.getElementById('download-all') as HTMLButtonElement;
const midiList = document.getElementById('midi-list') as HTMLUListElement;
const charsetSelect = document.getElementById('charset-select') as HTMLSelectElement;
const metaView = document.getElementById('meta-view') as HTMLDivElement;
const config = document.getElementById('config') as HTMLDivElement;
const isDefaultSpan = document.querySelector('.is-default') as HTMLSpanElement;

// XF情報の型
type XFInfo = {
  共通: { type: string; text: string }[];
  言語別: { type: string; text: string }[];
};

// 通常のメタイベント
type NormalMetaEvent = {
  type: string;
  text: string;
};

// XFメタイベント
type XFMetaEvent = {
  type: 'XF';
  info: XFInfo;
};

// メタイベントの型
type MetaEvent = NormalMetaEvent | XFMetaEvent;

// トラックメタ情報の型
type TrackMeta = {
  track: number;
  meta: MetaEvent[];
};

// トラックメタリストの型
type TrackMetaList = TrackMeta[];

type FileSource = {
  name: string;
  charset: string;
  data: Uint8Array;
  isXF: boolean;
};

const extractSongName = (trackMetaList?: TrackMetaList) => {
  if (!trackMetaList) {
    return '';
  }
  let midiSongName = '';
  for (const track of trackMetaList) {
    if (!midiSongName) {
      const metaSongName = track.meta.find((m): m is NormalMetaEvent => m.type === '曲名' && 'text' in m);
      if (metaSongName) {
        midiSongName = metaSongName.text;
      }
    }
    const xfInfo = track.meta.find((m): m is XFMetaEvent => m.type === 'XF')?.info;
    if (xfInfo) {
      const xfSongName = xfInfo.言語別.find(item => item.type === '曲名')?.text || xfInfo.共通.find(item => item.type === '曲名')?.text;
      if (xfSongName) {
        return xfSongName;
      }
    }
  }
  return midiSongName;
};

const splitFileName = (fileName: string) => {
  const index = fileName.lastIndexOf('.');
  if (index <= 0) {
    return { stem: fileName, ext: '' };
  }
  return {
    stem: fileName.slice(0, index),
    ext: fileName.slice(index),
  };
};

const sanitizeFileStem = (value: string) => {
  const sanitized = value
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '');
  return sanitized || 'untitled';
};

const buildDownloadFileName = (originalFileName: string, detectedTitle: string) => {
  const { stem: originalStem, ext } = splitFileName(originalFileName);
  const safeStem = sanitizeFileStem(detectedTitle || originalStem);
  return `${safeStem}${ext}`;
};

const makeUniqueFileName = (candidateName: string, usedNames: Set<string>) => {
  if (!usedNames.has(candidateName)) {
    usedNames.add(candidateName);
    return candidateName;
  }
  const { stem, ext } = splitFileName(candidateName);
  let index = 2;
  while (true) {
    const nextName = `${stem} (${index})${ext}`;
    if (!usedNames.has(nextName)) {
      usedNames.add(nextName);
      return nextName;
    }
    index++;
  }
};

// MIDIメタイベントタイプ
const META_EVENT_TYPES: Record<number, string> = {
  0x03: '曲名', // Sequence/Track Name
  0x02: '著作権', // Copyright Notice
  0x01: 'テキスト', // Text Event
  0x05: '歌詞', // Lyrics
  0x06: 'マーカー', // Marker
  0x07: 'キューポイント', // Cue Point
};

// XFインフォメーション項目
const XF_INFO_TYPES: Record<string, string[]> = {
  XFhd: [
    'ID',
    '発表年月日',
    '制作地',
    '曲のジャンル',
    'リズムのビート',
    'メロディーパートの主な楽器',
    '歌唱タイプ',
    '作曲者',
    '作詞者',
    '編曲者',
    '演奏者/歌唱者',
    '楽曲データ制作者',
    'キーワード',
  ],
  XFln: [
    'ID',
    '言語情報',
    '曲名',
    '作曲者',
    '作詞者',
    '編曲者',
    '演奏者/歌唱者',
    '楽曲データ制作者',
  ]
};

// XFの文字コードマッピング
const XF_CHARSET: Record<string, string> = {
  'L1': 'Latin1',
  'JP': 'Shift-JIS',
  'KR': 'ISO-2022-KR',
  'HZ': 'HZ-GB-2312',
  'B5': 'Big5',
  'CY': 'KOI8-R',
  'VN': 'CP1258',
};

const textDecode = (data: Uint8Array, charset: string) => {
  try {
    return new TextDecoder(charset).decode(data);
  } catch {
    return new TextDecoder('Latin1').decode(data);
  }
};

let defaultCharset = charsetSelect.value;

// 可変長値のデコード
function readVarLen(data: Uint8Array, offset: number): { value: number, next: number } {
  let value = 0;
  let i = offset;
  while (true) {
    const b = data[i++];
    value = (value << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) break;
  }
  return { value, next: i };
}

const parseMidi = (fileSource: FileSource) => {
  const data = fileSource.data;
  const isMidi =  data[0] === 0x4d && data[1] === 0x54 && data[2] === 0x68 && data[3] === 0x64;
  if (!isMidi) {
    throw new Error('MIDIファイルではありません。');
  }

  // トラックごとのメタ情報リスト
  const trackMetaList: TrackMetaList = [];

  // ヘッダチャンクをスキップ
  let offset = 14; // MThd(4) + size(4) + format(2) + ntrks(2) + division(2)
  let trackCount = 0;
  while (offset < data.length) {
    // チャンクの先頭を探す
    if (!(data[offset] === 0x4d && data[offset+1] === 0x54 && data[offset+2] === 0x72 && data[offset+3] === 0x6b /* MTrk */
      || data[offset] === 0x58 && data[offset+1] === 0x46 && data[offset+2] === 0x49 && data[offset+3] === 0x48 /* XFIH */)) {
      offset++;
      continue;
    }
    // チャンクサイズ
    const chunkSize = (data[offset+4]<<24) | (data[offset+5]<<16) | (data[offset+6]<<8) | (data[offset+7]);
    let i = offset + 8;
    const end = i + chunkSize;
    let metaList: ({ type: string, text: string } | { type: 'XF', info: { 共通: { type: string, text: string }[], 言語別: { type: string, text: string }[] } })[] = [];
    let runningStatus = 0;
    while (i < end) {
      // delta time
      const { next: afterDelta } = readVarLen(data, i);
      i = afterDelta;
      let status = data[i];
      if (status < 0x80) {
        // running status
        status = runningStatus;
      } else {
        i++;
        runningStatus = status;
      }
      if (status === 0xff) {
        // meta event
        const metaType = data[i++];
        const { value: len, next: afterLen } = readVarLen(data, i);
        i = afterLen;
        if (META_EVENT_TYPES[metaType]) {
          const type = (() => {
            if (trackCount > 0 && META_EVENT_TYPES[metaType] === '曲名') {
              return 'トラック名';
            }
            return META_EVENT_TYPES[metaType];
          })();
          const rawText = data.slice(i, i + len);
          let text = textDecode(rawText, fileSource.charset);
          const firstFourChars = text.slice(0, 4);
          if (firstFourChars === 'XFhd' || firstFourChars === 'XFln') {
            fileSource.isXF = true;
            if (firstFourChars === 'XFln') {
              const infoItems = text.split(':');
              const language = infoItems[1] || 'L1';
              if (XF_CHARSET[language] !== fileSource.charset) {
                fileSource.charset = XF_CHARSET[language];
                return parseMidi(fileSource);
              }
            }
            // XF項目を共通・言語別で分けて格納
            const infoItems = text.split(':');
            const types = XF_INFO_TYPES[firstFourChars];
            const typeString = firstFourChars === 'XFhd' ? '共通' : '言語別';
            // XF構造をmetaListに格納
            let xfInfo = { 共通: [] as { type: string, text: string }[], 言語別: [] as { type: string, text: string }[] };
            for (const [index, item] of infoItems.entries()) {
              if (index > 0 && types[index] && item) {
                xfInfo[typeString].push({ type: types[index], text: item });
              }
            }
            // 既存のXF構造があればマージ
            const last = metaList[metaList.length - 1];
            if (last && last.type === 'XF') {
              (last as any).info[typeString].push(...xfInfo[typeString]);
            } else {
              metaList.push({ type: 'XF', info: xfInfo });
            }
          } else {
            if (text) {
              metaList.push({ type, text });
            }
          }
        }
        // トラック終端イベントならbreak
        if (metaType === 0x2f && len === 0) {
          break;
        }
        i += len;
      } else if (status >= 0x80 && status <= 0xef) {
        // MIDIイベント
        const eventType = status & 0xf0;
        if (eventType === 0xc0 || eventType === 0xd0) {
          i += 1;
        } else {
          i += 2;
        }
      } else if (status === 0xf0 || status === 0xf7) {
        // SysExイベント
        const { value: len, next: afterLen } = readVarLen(data, i);
        i = afterLen + len;
      } else {
        // 不明なイベント
        i++;
      }
    }
    trackMetaList.push({ track: trackCount + 1, meta: metaList });
    trackCount++;
    offset = end;
  }

  return trackMetaList;
};

const renderMidiList = (fileSources: FileSource[]) => {
  const fileTrackMetaLists: { name: string, meta?: TrackMetaList, error?: any }[] = fileSources.map(fileSource => {
    try {
      const meta = parseMidi(fileSource);
      return { name: fileSource.name, meta };
    } catch ( error: any ) {
      return { name: fileSource.name, error };
    }
  });
  // midiListをクリア
  midiList.textContent = '';
  const html = fileTrackMetaLists.map(file => {
    const songName = extractSongName(file.meta);
    return `<li>
      <button value="${htmlspecialchars(file.name)}" data-song-name="${htmlspecialchars(songName || '')}">
        ${songName ? `<div class="song-name">${htmlspecialchars(songName)}</div>` : ""}
        <div class="file-name">${htmlspecialchars(file.name)}</div>
      </button>
    </li>`;
  }).join('\n');
  midiList.innerHTML = html;
  const hasFiles = fileSources.length > 0;
  downloadAllButton.hidden = !hasFiles;
  downloadAllButton.disabled = !hasFiles;
};

const renderMetaView = (fileTrackMetaList: { name: string, meta?: TrackMetaList, error?: any }, fileSource: FileSource) => {
  // metaViewをクリア
  metaView.textContent = '';
  let hasMeta = false;
  const fileNameDl = document.createElement('dl');
  const fileNameDt = document.createElement('dt');
  fileNameDt.textContent = 'ファイル名';
  const fileNameDd = document.createElement('dd');
  fileNameDd.textContent = fileTrackMetaList.name;
  fileNameDl.appendChild(fileNameDt);
  fileNameDl.appendChild(fileNameDd);
  metaView.appendChild(fileNameDl);
  for (const track of fileTrackMetaList.meta || []) {
    if (track.meta.length === 0) continue;
    hasMeta = true;
    const fieldset = document.createElement('fieldset');
    const trackTitle = document.createElement('legend');
    trackTitle.textContent = `Track ${track.track}`;
    fieldset.appendChild(trackTitle);
    const dl = document.createElement('dl');
    for (const meta of track.meta) {
      if (meta.type === 'XF') {
        // XF項目をdlの入れ子で表示
        const xf = (meta as any).info;
        for (const key of ['共通', '言語別'] as const) {
          if (xf[key].length > 0) {
            const dt = document.createElement('dt');
            dt.textContent = `XF項目（${key}）`;
            dl.appendChild(dt);
            const dd = document.createElement('dd');
            const innerDl = document.createElement('dl');
            for (const item of xf[key]) {
              const innerDt = document.createElement('dt');
              innerDt.textContent = item.type;
              const innerDd = document.createElement('dd');
              innerDd.textContent = item.text;
              innerDl.appendChild(innerDt);
              innerDl.appendChild(innerDd);
            }
            dd.appendChild(innerDl);
            dl.appendChild(dd);
          }
        }
      } else if ('text' in meta) {
        const dt = document.createElement('dt');
        dt.textContent = meta.type;
        const dd = document.createElement('dd');
        dd.textContent = meta.text;
        dl.appendChild(dt);
        dl.appendChild(dd);
      }
    }
    fieldset.appendChild(dl);
    metaView.appendChild(fieldset);
  }
  if (!hasMeta) {
    const p = document.createElement('p');
    p.textContent = 'メタ情報が見つかりませんでした。';
    metaView.appendChild(p);
  }
  charsetSelect.value = fileSource.charset;
  charsetSelect.disabled = fileSource.isXF;
  config.hidden = !hasMeta;
};

const initialFileInputText = fileInputText.textContent;
const initialDownloadAllButtonText = downloadAllButton.textContent || '';
let fileSources: FileSource[] = [];
fileInput.addEventListener('change', async () => {
  const files = fileInput.files;
  if (!files || files.length === 0) {
    fileSources = [];
    songNameDiv.textContent = '';
    fileInputText.textContent = initialFileInputText;
    midiList.textContent = '';
    isDefaultSpan.hidden = false;
    charsetSelect.value = defaultCharset;
    charsetSelect.disabled = false;
    config.hidden = false;
    metaView.textContent = '';
    downloadAllButton.hidden = true;
    downloadAllButton.disabled = true;
    return;
  }
  fileInputText.textContent = `${files.length}個のファイル`;
  config.hidden = true;
  isDefaultSpan.hidden = true;
  fileSources = await Promise.all([...files]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(async file => ({
    name: file.name,
    charset: defaultCharset,
    data: new Uint8Array(await file.arrayBuffer()),
    isXF: false
  })));
  renderMidiList(fileSources);
});

const switchPanel = (elem: HTMLElement) => {
  const pairElem = elem === sub ? metaView : sub;
  pairElem.hidden = true;
  elem.hidden = false;
  if (elem === metaView) {
    back.hidden = false;
  } else {
    back.hidden = true;
    document.title = initialTitle;
    songNameDiv.textContent = '';
    midiList.querySelector('.active')?.classList.remove('active');
    metaView.textContent = '';
  }
};

window.addEventListener('popstate', (e) => {
  const fileName = e.state?.fileName as string;
  if (fileName) {
    selectMidiFile(fileName);
  } else {
    switchPanel(sub);
  }
});

back.addEventListener('click', () => history.back());

const selectMidiFile = (fileName: string, trusted: boolean = false) => {
  const fileSource = fileSources.find(f => f.name === fileName);
  if (!fileSource) {
    return;
  }
  const button = midiList.querySelector(`button[value='${fileName}']`) as HTMLButtonElement;
  if (!button) {
    return;
  }
  midiList.querySelector('.active')?.classList.remove('active');
  button.classList.add('active');
  const songName = button.dataset.songName;
  document.title = `${initialTitle} - ${songName || fileName}`;
  songNameDiv.textContent = songName || fileName;
  let fileTrackMetaList: { name: string, meta?: TrackMetaList, error?: any };
  try {
    const meta = parseMidi(fileSource);
    fileTrackMetaList = { name: fileName, meta };
  } catch (error: any) {
    fileTrackMetaList = { name: fileName, error };
  }
  if ('error' in fileTrackMetaList) {
    metaView.textContent = fileTrackMetaList.error.message || 'MIDIファイルの解析に失敗しました。';
    config.hidden = true;
    return;
  } else if (!fileTrackMetaList.meta) {
    metaView.textContent = 'メタ情報が見つかりませんでした。';
    config.hidden = true;
    return;
  }
  renderMetaView(fileTrackMetaList, fileSource);
  if (isSmartphone()) {
    switchPanel(metaView);
    if (trusted) {
      history.pushState({ fileName }, '', '#metaView');
    }
  }
};

midiList.addEventListener('click', async (e) => {
  const button = (e.target as HTMLElement).closest('button') as HTMLButtonElement;
  if (!button) {
      return;
  }
  selectMidiFile(button.value, e.isTrusted);
});

midiList.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') {
    return;
  }
  const buttons = Array.from(midiList.querySelectorAll('button')) as HTMLButtonElement[];
  if (buttons.length === 0) {
    return;
  }
  e.preventDefault();
  const activeButton = midiList.querySelector('button.active') as HTMLButtonElement | null;
  let nextIndex = 0;
  if (activeButton) {
    const currentIndex = buttons.indexOf(activeButton);
    if (e.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % buttons.length;
    } else {
      nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
    }
  }
  const button = buttons[nextIndex];
  selectMidiFile(button.value);
  button.focus();
});

charsetSelect.addEventListener('change', () => {
  if (!isDefaultSpan.hidden) {
    defaultCharset = charsetSelect.value;
  }
  const activeButton = midiList.querySelector('button.active') as HTMLButtonElement | null;
  if (!activeButton) return;
  const fileName = activeButton.value;
  const fileSource = fileSources.find(f => f.name === fileName);
  if (!fileSource) return;
  fileSource.charset = charsetSelect.value;
  renderMidiList(fileSources);
  if (fileName) {
    selectMidiFile(fileName);
  }
});

downloadAllButton.addEventListener('click', async () => {
  if (fileSources.length === 0) {
    return;
  }

  const buttonList = Array.from(midiList.querySelectorAll('button')) as HTMLButtonElement[];
  const zip = new JSZip();
  const usedNames = new Set<string>();

  downloadAllButton.disabled = true;
  downloadAllButton.textContent = 'ZIP作成中...';
  try {
    for (const [index, fileSource] of fileSources.entries()) {
      const detectedTitle = buttonList[index]?.dataset.songName || '';
      const candidateName = buildDownloadFileName(fileSource.name, detectedTitle);
      const uniqueName = makeUniqueFileName(candidateName, usedNames);
      zip.file(uniqueName, fileSource.data);
    }
    const zipBlob = await zip.generateAsync({ type: 'blob' });
    const url = URL.createObjectURL(zipBlob);
    const anchor = document.createElement('a');
    const stamp = new Date();
    const yyyy = stamp.getFullYear().toString();
    const mm = (stamp.getMonth() + 1).toString().padStart(2, '0');
    const dd = stamp.getDate().toString().padStart(2, '0');
    anchor.href = url;
    anchor.download = `midi-meta-viewer-${yyyy}${mm}${dd}.zip`;
    anchor.click();
    URL.revokeObjectURL(url);
  } catch (error) {
    console.error(error);
    alert('ZIPの作成に失敗しました。');
  } finally {
    downloadAllButton.textContent = initialDownloadAllButtonText;
    downloadAllButton.hidden = fileSources.length === 0;
    downloadAllButton.disabled = fileSources.length === 0;
  }
});

const layoutControl = () => {
  if (isSmartphone()) {
    const activeMidi = midiList.querySelector('.active');
    const fileName = activeMidi?.querySelector('button')?.value;
    if (activeMidi) {
      switchPanel(metaView);
      history.pushState({ fileName }, '', '#metaView');
    } else {
      switchPanel(sub);
    }
  } else {
    back.hidden = true;
    sub.hidden = metaView.hidden = false;
    history.replaceState({}, '', '/midi-meta-viewer');
  }
};

layoutControl();
isSmartphoneMedia.addEventListener('change', layoutControl);