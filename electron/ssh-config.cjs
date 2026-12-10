const fs = require('node:fs');
const path = require('node:path');

function homeDirectory(env = process.env) {
  return env.USERPROFILE || env.HOME || (process.platform === 'win32' ? process.env.USERPROFILE : '/');
}

function expandHome(value, home = homeDirectory()) {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2));
  return value;
}

function tokenize(line) {
  const words = [];
  let current = '';
  let quote = null;
  let escaped = false;
  let started = false;
  for (const character of line) {
    if (escaped) {
      current += character;
      escaped = false;
      started = true;
      continue;
    }
    if (character === '\\' && quote !== "'") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      else current += character;
      started = true;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (character === '#' && (!started || /\s/.test(current.at(-1) || ' '))) break;
    if (/\s/.test(character)) {
      if (started) words.push(current);
      current = '';
      started = false;
      continue;
    }
    current += character;
    started = true;
  }
  if (escaped) current += '\\';
  if (started) words.push(current);
  return words;
}

function wildcardRegex(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function globNames(directory, pattern) {
  try {
    return fs.readdirSync(directory).filter((name) => wildcardRegex(pattern).test(name));
  } catch {
    return [];
  }
}

function expandFilePattern(pattern, baseDirectory, home) {
  const expanded = expandHome(pattern, home);
  const absolute = path.resolve(path.isAbsolute(expanded) ? expanded : path.join(baseDirectory, expanded));
  const parsed = path.parse(absolute);
  const segments = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let candidates = [parsed.root];
  for (const segment of segments) {
    const next = [];
    for (const candidate of candidates) {
      if (segment.includes('*') || segment.includes('?')) {
        for (const name of globNames(candidate, segment)) next.push(path.join(candidate, name));
      } else {
        next.push(path.join(candidate, segment));
      }
    }
    candidates = next.slice(0, 256);
    if (candidates.length === 0) break;
  }
  return candidates.filter((candidate) => {
    try { return fs.statSync(candidate).isFile(); } catch { return false; }
  });
}

function flattenConfigFile(filePath, home, seen = new Set(), depth = 0) {
  if (depth > 12) return [];
  let realPath;
  let content;
  try {
    realPath = fs.realpathSync(filePath);
    if (seen.has(realPath)) return [];
    const info = fs.statSync(realPath);
    if (!info.isFile() || info.size > 1024 * 1024) return [];
    content = fs.readFileSync(realPath, 'utf8');
  } catch {
    return [];
  }
  seen.add(realPath);
  const lines = [];
  for (const line of content.split(/\r?\n/)) {
    const words = tokenize(line);
    if (words.length > 1 && words[0].toLowerCase() === 'include') {
      for (const includePattern of words.slice(1)) {
        for (const includePath of expandFilePattern(includePattern, path.dirname(realPath), home)) {
          lines.push(...flattenConfigFile(includePath, home, seen, depth + 1));
        }
      }
    } else if (words.length > 0) {
      lines.push(words);
    }
  }
  return lines;
}

function hostPatternMatches(host, pattern) {
  return wildcardRegex(pattern).test(host);
}

function hostSectionMatches(host, patterns) {
  const positive = patterns.filter((pattern) => !pattern.startsWith('!'));
  const negative = patterns.filter((pattern) => pattern.startsWith('!')).map((pattern) => pattern.slice(1));
  if (negative.some((pattern) => hostPatternMatches(host, pattern))) return false;
  return positive.length === 0 || positive.some((pattern) => hostPatternMatches(host, pattern));
}

function readConfigOptions(host, { env = process.env, platform = process.platform, home = homeDirectory(env) } = {}) {
  const configFiles = [];
  const userConfig = path.join(home, '.ssh', 'config');
  configFiles.push(...flattenConfigFile(userConfig, home));
  const systemConfig = platform === 'win32'
    ? path.join(env.ProgramData || 'C:\\ProgramData', 'ssh', 'ssh_config')
    : '/etc/ssh/ssh_config';
  if (systemConfig !== userConfig) configFiles.push(...flattenConfigFile(systemConfig, home));

  const options = Object.create(null);
  let section = 'global';
  let matches = [];
  for (const words of configFiles) {
    if (words.length < 2) continue;
    const key = words[0].toLowerCase();
    const values = words.slice(1);
    if (key === 'host') {
      section = 'host';
      matches = values;
      continue;
    }
    if (key === 'match') {
      section = 'match';
      matches = [];
      continue;
    }
    if (section !== 'global' && !(section === 'host' && hostSectionMatches(host, matches))) continue;
    if (key === 'identityfile') {
      options.identityFiles ||= [];
      options.identityFiles.push(...values.map((value) => {
        const expanded = expandHome(value, home);
        return path.isAbsolute(expanded) ? expanded : path.join(home, expanded);
      }));
    } else if (key === 'proxyjump' || key === 'proxycommand') {
      if (!Object.hasOwn(options, key)) options[key] = values.join(' ');
    } else if (!Object.hasOwn(options, key)) {
      options[key] = values.join(' ');
    }
  }
  return options;
}

function interpolate(value, variables) {
  return value.replace(/%%|%[dhnpr]/g, (token) => {
    if (token === '%%') return '%';
    return variables[token[1]] ?? token;
  });
}

function resolveOpenSshProfile(profile, { env = process.env, platform = process.platform } = {}) {
  const originalHost = String(profile.host || '').trim();
  const options = readConfigOptions(originalHost, { env, platform });
  if (options.proxyjump && options.proxyjump.toLowerCase() !== 'none') {
    throw new Error('Dieser OpenSSH-Host verwendet ProxyJump. MCSC kann diese Proxy-Konfiguration noch nicht sicher übernehmen.');
  }
  if (options.proxycommand && options.proxycommand.toLowerCase() !== 'none') {
    throw new Error('Dieser OpenSSH-Host verwendet ProxyCommand. MCSC führt lokale Shell-Befehle aus Sicherheitsgründen nicht aus.');
  }
  const host = (options.hostname || originalHost).replace(/^\[|\]$/g, '');
  const configuredPort = Number.parseInt(options.port, 10);
  const port = profile.port === 22 && Number.isInteger(configuredPort) && configuredPort >= 1 && configuredPort <= 65535
    ? configuredPort
    : profile.port;
  const username = profile.username || options.user || '';
  const variables = {
    d: homeDirectory(env),
    h: host,
    n: originalHost,
    p: String(port),
    r: username,
  };
  let identityFile = null;
  const home = homeDirectory(env);
  const configuredIdentities = options.identityFiles || [];
  const defaultIdentities = ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((name) => path.join(home, '.ssh', name));
  for (const configured of [...configuredIdentities, ...defaultIdentities]) {
    const expanded = interpolate(configured, variables);
    for (const candidate of expandFilePattern(expanded, home, home)) {
      try {
        const info = fs.statSync(candidate);
        if (info.isFile() && info.size <= 1024 * 1024) {
          identityFile = candidate;
          break;
        }
      } catch { /* Try the next configured identity. */ }
    }
    if (identityFile) break;
  }
  const identityAgentOption = options.identityagent;
  const identityAgent = !identityAgentOption
    ? undefined
    : identityAgentOption.toLowerCase() === 'none'
      ? null
      : identityAgentOption === 'SSH_AUTH_SOCK'
        ? env.SSH_AUTH_SOCK || null
        : interpolate(expandHome(identityAgentOption, homeDirectory(env)), variables);
  if (identityAgent === null) return { host, port, username, identityFile, identityAgent: null, options };
  return { host, port, username, identityFile, identityAgent, options };
}

module.exports = {
  expandFilePattern,
  hostPatternMatches,
  readConfigOptions,
  resolveOpenSshProfile,
  tokenize,
};
