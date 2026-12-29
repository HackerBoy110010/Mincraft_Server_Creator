const BRIDGE_METHODS = new Set([
  'bridge.hello', 'profiles.list', 'dashboard.snapshot', 'server.logs', 'server.backup',
  'server.start', 'server.stop', 'server.restart', 'server.autostart', 'server.version.options', 'server.version.update',
  'eula.accept', 'settings.get', 'settings.update', 'settings.memory.set', 'settings.zgc.set', 'rcon.enable',
  'geyser.config.get', 'geyser.config.update', 'geyser.config.update_yaml',
  'players.list', 'players.permissions', 'players.permission_action',
  'library.search', 'library.install', 'library.installed', 'library.update',
  'files.list', 'files.trash.list', 'files.read', 'files.write', 'files.mkdir', 'files.rename', 'files.delete', 'files.restore',
  'files.upload.begin', 'files.upload.chunk', 'files.upload.finish', 'files.upload.cancel',
  'files.download.begin', 'files.download.chunk', 'files.download.finish',
]);

module.exports = { BRIDGE_METHODS };
