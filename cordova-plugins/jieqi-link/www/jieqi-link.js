/**
 * Thin Cordova bridge for the JieQi link plugin. All protocol logic lives in the web bundle; this
 * module only turns plugin callbacks into Promises and exposes the long-lived event watch.
 */
var exec = require('cordova/exec');

var SERVICE = 'JieqiLink';

function call(action, args) {
  return new Promise(function (resolve, reject) {
    exec(resolve, reject, SERVICE, action, args || []);
  });
}

function normalizeError(error) {
  if (error && typeof error === 'object') return error;
  if (typeof error === 'string') {
    try {
      return JSON.parse(error);
    } catch (e) {
      return { code: 'E_UNKNOWN', message: error };
    }
  }
  return { code: 'E_UNKNOWN', message: String(error || 'unknown error') };
}

function safe(action, args) {
  return call(action, args).catch(function (error) {
    throw normalizeError(error);
  });
}

module.exports = {
  watch: function (onEvent) {
    exec(
      function (event) {
        try {
          onEvent(event);
        } catch (e) {
          console.warn('[jieqi-link] event handler failed', e);
        }
      },
      function () {},
      SERVICE,
      'watch',
      [],
    );
  },
  startLanHost: function (options) {
    return safe('startLanHost', [options || {}]);
  },
  discoverLan: function (options) {
    return safe('discoverLan', [options || {}]);
  },
  joinLan: function (options) {
    return safe('joinLan', [options || {}]);
  },
  stop: function () {
    return safe('stop', []);
  },
  send: function (options) {
    return safe('send', [options || {}]);
  },
  dropPeer: function (options) {
    return safe('dropPeer', [options || {}]);
  },
  btStatus: function () {
    return safe('btStatus', []);
  },
  btRequestPermissions: function () {
    return safe('btRequestPermissions', []);
  },
  btRequestEnable: function () {
    return safe('btRequestEnable', []);
  },
  btRequestDiscoverable: function (options) {
    return safe('btRequestDiscoverable', [options || {}]);
  },
  btOpenSettings: function () {
    return safe('btOpenSettings', []);
  },
  startBtHost: function () {
    return safe('startBtHost', []);
  },
  joinBt: function (options) {
    return safe('joinBt', [options || {}]);
  },
};
