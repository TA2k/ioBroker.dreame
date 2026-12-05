'use strict';

/*
 * Created with @iobroker/create-adapter v2.6.3
 */
// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
const utils = require('@iobroker/adapter-core');
const { I18n } = require('@iobroker/adapter-core');
const { join } = require('node:path');
const axios = require('axios').default;
const axiosRetry = require('axios-retry').default;
const Json2iob = require('json2iob');
const crypto = require('node:crypto');
const mqtt = require('mqtt');
const zlib = require('node:zlib');
const { buildGoToPointIn, parsePositionPair } = require('./lib/go-to-point');
const { ReachabilityTracker } = require('./lib/reachability');
const { isR2253Model } = require('./lib/specs/station');
const { isSF25, statusTopic: sf25StatusTopic } = require('./lib/specs/sf25');
const { SF25Controller } = require('./lib/sf25');
//check if canvas is available because is optional dependency
let createCanvas;
let ImageData;
try {
  ({ createCanvas, ImageData } = require('canvas'));
} catch (e) {
  // canvas is optional — logged in onReady via this.log
}

const { decodeMultiMapData } = require('./lib/dreame');
// Karten-Steuerung dieses Forks. Liegt bewusst in einer eigenen Datei, damit main.js so
// nah wie moeglich am Original von TA2k bleibt und ein Abgleich mit neuen Versionen
// moeglichst konfliktfrei laeuft. Die Methoden werden unten an die Adapter-Klasse
// geheftet und verhalten sich dadurch exakt wie zuvor.

const mapController = require('./lib/mapController');

const { getRoomDisplayName, buildSegmentTypeMap } = require('./lib/cleanset');
const { parseScheduleBlob } = require('./lib/schedule');

// Termine (SIID 8-2): Slug->i18n-Key Mapping fuer die Enum-Anzeigewerte in .rooms/
// .parameters. Die Slugs selbst kommen bereits aus lib/schedule.js (decodeRoomsWord/
// decodeAllRoomsWord) - hier wird nur noch der sprachabhaengige Anzeigetext ergaenzt.
const SCHEDULE_MODE_KEYS = Object.freeze({
  vacuum: 'vacuum.cleaning-mode.vacuuming',
  mop: 'vacuum.cleaning-mode.mopping',
  'vacuum-mop': 'vacuum.cleaning-mode.sweep-mop',
  // Vierter all_rooms-Modus hat kein Aequivalent im live remote.cleaning-mode-Enum
  // (das kennt nur 0-3/2-Bit) - eigener Key statt Wiederverwendung von
  // vacuum.cleaning-mode.mop-after-sweep, siehe WIDGET_TERMINE_PLAN.md S6.
  'mop-after-vacuum': 'vacuum.schedule.mode.mop-after-vacuum',
});
const SCHEDULE_SUCTION_KEYS = Object.freeze({
  quiet: 'vacuum.suction-level.quiet',
  standard: 'vacuum.suction-level.standard',
  strong: 'vacuum.suction-level.strong',
  // Schedule-Slug heisst "max", bestehender Key/Anzeigetext ist "turbo"/"Turbo" -
  // bewusste Wiederverwendung (Sign-off David), siehe WIDGET_TERMINE_PLAN.md S6.
  max: 'vacuum.suction-level.turbo',
});
const SCHEDULE_ROUTE_KEYS = Object.freeze({
  standard: 'vacuum.cleaning-route.standard',
  intensive: 'vacuum.cleaning-route.intensive',
  deep: 'vacuum.cleaning-route.deep',
  quick: 'vacuum.cleaning-route.quick',
});
// termin.type ('rooms'/'shortcut'/'all_rooms', siehe lib/schedule.js detectScheduleType)
// war urspruenglich als technisches Feld gedacht, wird aber live im Objektbaum angezeigt -
// auf Wunsch (Live-Test-Feedback) ebenfalls uebersetzt statt roher Slug.
const SCHEDULE_TYPE_KEYS = Object.freeze({
  rooms: 'vacuum.schedule.type.rooms',
  all_rooms: 'vacuum.schedule.type.all-rooms',
  shortcut: 'vacuum.schedule.type.shortcut',
});

// Issue #141: die Dreame-Cloud liefert diese drei Leaf-Felder inkonsistent mal als number,
// mal als string. setMapInfos() leitet common.type per typeof ab (getType()) - ohne
// Normalisierung flackert der Typ bei jedem Wechsel und ioBroker loggt "State value to set
// ... has to be type X but received type Y" (~165 Zeilen/Minute waehrend Reinigungslaeufen).
// Je nach Nachrichtenform stehen die Felder in setMapInfos()' Mirror-Schleife entweder direkt
// auf oberster Ebene (live auf r9419h verifiziert: map.timestamp_ms/.moptype/.l2r) oder
// verschachtelt unter einem 'cover'-Override-Objekt (map.cover.timestamp_ms/...), siehe
// lib/haDecode.js "'cover' in dataJson" - dieselbe Normalisierung greift an beiden Stellen.
// Allowlist statt Inline-Checks, damit spaetere aehnliche Faelle (siehe #3, #82) sich leicht
// ergaenzen lassen - bewusst NICHT auf alle map.*-Felder generalisiert.
const MAP_COVER_NUMERIC_FIELDS = new Set(['timestamp_ms', 'moptype', 'l2r']);

const BRAND_CONFIG = {
  dreame: {
    domain: 'eu.iot.dreame.tech:13267',
    tenantId: '000000',
    authorization: 'Basic ZHJlYW1lX2FwcHYxOkFQXmR2QHpAU1FZVnhOODg=',
    meta: 'cv=i_829',
    rlcKey: 'EETjszu*XI5znHsI',
    mqttFallback: 'app.mt.eu.iot.dreame.tech:19973',
    iotComPrefix: '10000',
  },
  mova: {
    domain: 'eu.iot.mova-tech.com:13267',
    tenantId: '000002',
    authorization: 'Basic bW92YV9hcHA6VjdLb0NoTFc4dkhBQ3FHYg==',
    meta: 'cv=i_829',
    rlcKey: 'gigxlmqwZ]7oWZUF',
    mqttFallback: 'app.mt.eu.iot.mova-tech.com:19974',
    iotComPrefix: '20000',
  },
};

const DreameLevel = Object.freeze({
  0: 'Silent',
  1: 'Basic',
  2: 'Strong',
  3: 'Full Speed',
});
const DreameCleaningMode = Object.freeze({
  0: 'Sweeping',
  1: 'Mopping',
  2: 'Sweeping and Mopping',
});
let Waterstr = '';
for (let i = 1; i < 6; i++) {
  Waterstr = Waterstr + i + ':Low ' + i + ',';
}
for (let i = 6; i < 17; i++) {
  Waterstr = Waterstr + i + ':Middle ' + i + ',';
}
for (let i = 17; i < 28; i++) {
  Waterstr = Waterstr + i + ':Height ' + i + ',';
}
for (let i = 28; i < 33; i++) {
  Waterstr = Waterstr + i + ':Ultra ' + i + ',';
}
const DreameWaterVolume = Object.fromEntries(
  Waterstr.replace(/,.$/, '')
    .split(',')
    .map((i) => i.split(':')),
);
const DreameRepeat = Object.freeze({
  1: '1',
  2: '2',
  3: '3',
});
const DreameRoute = Object.freeze({
  1: 'Standard',
  2: 'Intensive',
  3: 'Deep',
  546: 'Intelligent',
});
const DreameRoomClean = Object.freeze({
  0: 'No',
  1: 'Yes',
});
// D1c: Mindestdauer, die der Frischwassertank draussen sein muss, damit ein Wiedereinsetzen
// als "aufgefuellt" gilt und den wash-counter zuruecksetzt (siehe TANK_ANALYSE.md 5.3).
const WATERBOX_REMOVAL_THRESHOLD_MS = 10000;
const DEVICE_STATUS_STATES = Object.freeze({
  vacuum: {
    1: 'Cleaning',
    2: 'Standby',
    3: 'Paused',
    4: 'Paused',
    5: 'Returning to charge',
    6: 'Charging',
    7: 'Mopping',
    8: 'Mop Drying',
    9: 'Mop Washing',
    10: 'Returning to wash',
    11: 'Mapping',
    12: 'Cleaning',
    13: 'Charging Completed',
    14: 'Upgrading',
    15: 'Summon to clean',
    16: 'Self-Repairing',
    17: 'Returning to install the mop pad',
    18: 'Returning to remove the mop pad',
    19: 'Automatic water supply and drainage self testing',
    20: 'Cleaning Mop Pad and Adding Water',
    21: 'Cleaning paused',
    22: 'Auto-Emptying',
    23: 'Remote Controlled Cleaning',
    24: 'Smart Charging',
    25: 'Second cleaning underway',
    26: 'Following',
    27: 'Spot cleaning',
    28: 'Returning for dust collection',
    29: 'Waiting for tasks',
    30: 'Cleaning the washboard base',
    31: 'Returning to drain',
    32: 'Draining',
    33: 'Water Supply and Drainage Emptying',
    34: 'Emptying',
    35: 'Dust bag drying',
    36: 'Dust bag drying paused',
    37: 'Heading to extra cleaning',
    38: 'Extra cleaning',
    95: 'Finding pet paused',
    96: 'Finding pet',
    97: 'Shortcut running',
    98: 'Camera Monitoring',
    99: 'Camera monitoring paused',
    101: 'Initial deep cleaning',
    102: 'Initial deep cleaning paused',
    103: 'Sanitizing',
    104: 'Sanitizing with dry',
    105: 'Changing mop',
    106: 'Changing mop paused',
    107: 'Floor maintaining',
    108: 'Floor maintaining paused',
    116: 'Installing mop pad',
    117: 'Removing mop pad',
    121: 'Entering dock',
    122: 'Exiting dock',
  },
  mower: {
    1: 'Working',
    2: 'Standby',
    3: 'Working',
    4: 'Paused',
    5: 'Returning Charge',
    6: 'Charging',
    7: 'Error',
    8: 'Raining Pause',
    9: 'Initializing',
    10: 'Leaving Station',
    11: 'Mapping',
    12: 'Border Mowing',
    13: 'Charging Completed',
    14: 'Upgrading',
    15: 'Relocating',
    16: 'Task Navigating',
  },
  swbot: {
    0: 'Online',
    1: 'Charging',
    2: 'Charging complete',
    3: 'Updating',
  },
  airp: {
    1: 'Working',
    2: 'Standby',
  },
  hold: {
    1: 'Mopping',
    2: 'Offline',
    3: 'Standby',
    4: 'Charging',
    5: 'Self-Cleaning',
    6: 'Drying',
    7: 'Sleeping Mode',
    8: 'Vacuuming',
    9: 'Adding clean water',
    10: 'Pausing',
    11: 'Pausing',
    12: 'Pausing',
    13: 'OTA Upgrading',
    14: 'Voice Package Upgrading',
    15: 'Charging Completed',
    16: 'Mopping',
    17: 'Mopping',
    18: 'Mopping',
    19: 'Mopping',
    20: 'Mopping',
    21: 'Mopping',
    22: 'Mopping',
    23: 'Drying',
    24: 'Drying',
    25: 'Drying',
    26: 'Self-Cleaning',
    27: 'Self-Cleaning',
    28: 'Self-Cleaning',
  },
});

// HA-kompatible Property Namen (aus Home Assistant dreame-vacuum types.py)
const PROPERTY_NAME_MAP = Object.freeze({
  // SIID 2 - Vacuum (Robot Cleaner)
  '2-1': 'state',
  '2-2': 'error',
  // SIID 3 - Battery
  '3-1': 'battery_level',
  '3-2': 'charging_status',
  // SIID 4 - Vacuum Extend (Hauptservice)
  '4-1': 'status',
  '4-2': 'cleaning_time',
  '4-3': 'cleaned_area',
  '4-4': 'suction_level',
  '4-5': 'water_volume',
  '4-6': 'water_tank',
  '4-7': 'task_status',
  '4-8': 'cleaning_start_time',
  '4-9': 'clean_log_file_name',
  '4-10': 'cleaning_properties',
  '4-11': 'resume_cleaning',
  '4-12': 'carpet_boost',
  '4-13': 'clean_log_status',
  '4-14': 'serial_number',
  '4-15': 'remote_control',
  '4-16': 'mop_cleaning_remainder',
  '4-17': 'cleaning_paused',
  '4-18': 'faults',
  '4-19': 'nation_matched',
  '4-20': 'relocation_status',
  '4-21': 'obstacle_avoidance',
  '4-22': 'ai_detection',
  '4-23': 'cleaning_mode',
  '4-24': 'upload_map',
  '4-25': 'self_wash_base_status',
  '4-26': 'customized_cleaning',
  '4-27': 'child_lock',
  '4-28': 'carpet_sensitivity',
  '4-29': 'tight_mopping',
  '4-30': 'cleaning_cancel',
  '4-31': 'y_clean',
  '4-32': 'water_electrolysis',
  '4-33': 'carpet_recognition',
  '4-34': 'self_clean',
  '4-35': 'warn_status',
  '4-36': 'carpet_avoidance',
  '4-37': 'auto_add_detergent',
  '4-38': 'capability',
  '4-39': 'save_water_tips',
  '4-40': 'drying_time',
  '4-41': 'no_water_warning',
  '4-45': 'auto_mount_mop',
  '4-46': 'mop_wash_level',
  '4-47': 'scheduled_clean',
  '4-48': 'quick_command',
  '4-49': 'intelligent_recognition',
  '4-50': 'auto_switch_settings',
  '4-51': 'auto_water_refilling',
  '4-52': 'mop_in_station',
  '4-53': 'mop_pad_installed',
  // SIID 5 - DND
  '5-1': 'dnd',
  '5-2': 'dnd_start',
  '5-3': 'dnd_end',
  '5-4': 'dnd_task',
  // SIID 6 - Map
  '6-1': 'map_data',
  '6-2': 'frame_info',
  '6-3': 'object_name',
  '6-4': 'map_extend_data',
  '6-5': 'robot_time',
  '6-6': 'result_code',
  '6-7': 'multi_floor_map',
  '6-8': 'map_list',
  '6-9': 'recovery_map_list',
  '6-10': 'map_recovery',
  '6-11': 'map_recovery_status',
  '6-13': 'old_map_data',
  '6-14': 'backup_map_status',
  '6-15': 'wifi_map',
  // SIID 7 - Audio
  '7-1': 'volume',
  '7-2': 'voice_packet_id',
  '7-3': 'voice_change_status',
  '7-4': 'voice_change',
  // SIID 8 - Time
  '8-1': 'timezone',
  '8-2': 'schedule',
  '8-3': 'schedule_id',
  '8-4': 'schedule_cancel_reason',
  '8-5': 'cruise_schedule',
  // SIID 9 - Main Brush
  '9-1': 'main_brush_time_left',
  '9-2': 'main_brush_left',
  // SIID 10 - Side Brush
  '10-1': 'side_brush_time_left',
  '10-2': 'side_brush_left',
  // SIID 11 - Filter
  '11-1': 'filter_left',
  '11-2': 'filter_time_left',
  // SIID 12 - Clean Logs / Statistics
  '12-1': 'first_cleaning_date',
  '12-2': 'total_cleaning_time',
  '12-3': 'cleaning_count',
  '12-4': 'total_cleaned_area',
  // SIID 13 - Map Saving
  '13-1': 'map_saving',
  // SIID 15 - Collect Dust / Auto Empty
  '15-1': 'auto_dust_collecting',
  '15-2': 'auto_empty_frequency',
  '15-3': 'dust_collection',
  '15-5': 'auto_empty_status',
  // SIID 16 - Sensor
  '16-1': 'sensor_dirty_left',
  '16-2': 'sensor_dirty_time_left',
  // SIID 17 - Secondary Filter
  '17-1': 'secondary_filter_left',
  '17-2': 'secondary_filter_time_left',
  // SIID 18 - Mop
  '18-1': 'mop_pad_left',
  '18-2': 'mop_pad_time_left',
  // SIID 19 - Silver Ion
  '19-1': 'silver_ion_time_left',
  '19-2': 'silver_ion_left',
  // SIID 20 - Detergent
  '20-1': 'detergent_left',
  '20-2': 'detergent_time_left',
  // SIID 10001 - Camera/Stream
  '10001-1': 'stream_status',
  '10001-2': 'stream_audio',
  '10001-4': 'stream_record',
  '10001-5': 'take_photo',
  '10001-6': 'stream_keep_alive',
  '10001-7': 'stream_fault',
  '10001-9': 'camera_brightness',
  '10001-10': 'camera_light',
  '10001-99': 'stream_property',
  '10001-101': 'stream_cruise_point',
  '10001-103': 'stream_task',
  '10001-1003': 'stream_upload',
  '10001-1100': 'stream_code',
  '10001-1101': 'stream_set_code',
  '10001-1102': 'stream_verify_code',
  '10001-1103': 'stream_reset_code',
  '10001-2003': 'stream_space',
});

const MOWER_PROPERTY_NAME_MAP = Object.freeze({
  '9-1': 'blades_time_left',
  '9-2': 'blades_left',
  '4-42': 'map_index',
  '4-43': 'map_name',
  '4-44': 'cruise_type',
  '4-50': 'lensbrush_left',
  '4-58': 'task_type',
  '4-59': 'pet_detective',
  '4-62': 'back_clean_mode',
  '4-63': 'cleaning_progress',
  '4-83': 'device_capability',
  '12-5': 'total_runtime',
  '12-6': 'total_cruise_time',
});

let UpdateCleanset = true;
let CheckRCObject = false;
let CheckSCObject = false;
let CheckUObject = true;
class Dreame extends utils.Adapter {
  /**
   * @param {Partial<utils.AdapterOptions>} [options={}]
   */
  constructor(options) {
    super({
      ...options,
      name: 'dreame',
    });
    this.on('ready', this.onReady.bind(this));
    this.on('stateChange', this.onStateChange.bind(this));
    this.on('unload', this.onUnload.bind(this));

    this.deviceArray = [];
    this.states = {};
    this.json2iob = new Json2iob(this);
    this.requestClient = axios.create({
      withCredentials: true,
      timeout: 3 * 60 * 1000, //3min client timeout
    });
    axiosRetry(this.requestClient, {
      retries: 3,
      retryDelay: axiosRetry.exponentialDelay,
      onRetry: (retryCount, error) => {
        this.log.debug(`Retry ${retryCount}: ${error.message}`);
      },
      onMaxRetryTimesExceeded: (error) => {
        this.log.error(`Request failed after 3 retries: ${error.message}`);
      },
    });
    this.reachability = new ReachabilityTracker();
    this.remoteCommands = {};
    this.specStatusDict = {};
    this.specPropsToIdDict = {};
    this.specActionsToIdDict = {};
    this.specMetaDict = {};
    this.compoundRaw = {};
    this.createdStates = new Set();
    this.sf25 = new SF25Controller(this);
  }
  /**
   * Is called when databases are connected and adapter received configuration.
   */
  isMower(device) {
    return device && device.model && device.model.includes('mower');
  }
  isVacuum(device) {
    return this.getDeviceType(device) === 'vacuum';
  }
  getDeviceType(device) {
    if (isSF25(device)) return 'fwd';
    if (!device || !device.model) return 'vacuum';
    const model = device.model.toLowerCase();
    if (model.includes('mower')) return 'mower';
    if (model.includes('swbot')) return 'swbot';
    if (model.includes('airp')) return 'airp';
    if (model.includes('hold')) return 'hold';
    return 'vacuum';
  }
  // Praxis-Proxy fuer HA's "mop_pad_lifting" Capability (Tasshack dreame-vacuum types.py):
  // die volle Formel ist eine OR-Verknuepfung von fuenf Flags, von denen drei (mop_pad_lifting,
  // mop_pad_lifting_plus, mop_pad_unmounting) in ISSUES_FUER_TA2K.md nicht auf SIID/PIID
  // zurueckgefuehrt werden. Die verbleibende, dort als "in der Praxis ausreichend" markierte
  // Bedingung ist geraetespezifisch pruefbar: Waschstation (4-25) UND Absaugstation (15-5)
  // im MIoT-Spec des KONKRETEN Geraets (nicht der statischen lib/specs-Tabelle, die fuer
  // alle Staubsauger gleich ist und daher als Praesenz-Check untauglich waere).
  deviceHasMopPadLifting(device) {
    if (isSF25(device)) return false;
    const specType = device && device.spec_type;
    this._mopPadLiftingCache = this._mopPadLiftingCache || {};
    if (Object.prototype.hasOwnProperty.call(this._mopPadLiftingCache, specType)) {
      return this._mopPadLiftingCache[specType];
    }
    const spec = device && this.specs[specType];
    let result = false;
    if (spec && Array.isArray(spec.services)) {
      let siid = 0;
      let hasSelfWashBase = false;
      let hasAutoEmptyBase = false;
      for (const service of spec.services) {
        siid = service.iid ? service.iid : siid + 1;
        if (!service.properties) continue;
        let piid = 0;
        for (const property of service.properties) {
          piid = property.iid ? property.iid : piid + 1;
          if (siid === 4 && piid === 25) hasSelfWashBase = true;
          if (siid === 15 && piid === 5) hasAutoEmptyBase = true;
        }
      }
      result = hasSelfWashBase && hasAutoEmptyBase;
    }
    this._mopPadLiftingCache[specType] = result;
    return result;
  }
  // One-time migration: delete old phantom remote.<siid>-<piid> states created by the
  // pre-0664fd5 fallback, which incorrectly marked unknown properties as write:true.
  // Runs once per adapter instance, then marks itself done via a persistent state.
  async _cleanupPhantomRemoteStates() {
    const MARKER = 'info.phantomCleanupV1';
    if (await this.getObjectAsync(MARKER)) return;

    const allObjects = await this.getAdapterObjects();
    let count = 0;
    for (const [fullId, obj] of Object.entries(allObjects || {})) {
      if (!obj || obj.type !== 'state') continue;
      const c = obj.common || {};
      if (!/\.remote\.\d+-\d+$/.test(fullId)) continue;
      if (c.type !== 'mixed' || c.write !== true) continue;
      try {
        await this.delForeignObjectAsync(fullId);
        this.log.info(`[phantom-cleanup] Deleted legacy state: ${fullId}`);
        count++;
      } catch (e) {
        this.log.warn(`[phantom-cleanup] Could not delete ${fullId}: ${e.message}`);
      }
    }
    if (count > 0) {
      this.log.info(`[phantom-cleanup] Removed ${count} legacy remote state(s).`);
    } else {
      this.log.debug('[phantom-cleanup] No legacy states found.');
    }
    await this.extendObjectAsync(MARKER, {
      type: 'state',
      common: { name: 'Phantom Cleanup V1 done', type: 'boolean', role: 'indicator', write: false, read: true },
      native: {},
    });
    await this.setStateAsync(MARKER, true, true);
  }

  // One-time per-device migration: delete the SIID 4 / PIID 52 (mop-in-station) state on
  // r6001* devices. Confirmed dead on this family - permanently 0, never updates (Issue #119,
  // @SilentM1978 #issuecomment-5492429062). The REMOVE override stops it from being recreated;
  // this only cleans up objects from installs that predate the override. Runs once per device,
  // marks itself done via a per-device persistent state.
  async _cleanupDeadMopInStation(did) {
    const MARKER = `${did}.info.mopInStationCleanupV1`;
    if (await this.getObjectAsync(MARKER)) return;

    const path = `${did}.status.mop-in-station`;
    const existing = await this.getObjectAsync(path);
    if (existing) {
      try {
        await this.delObjectAsync(path);
        this.log.info(`[r6001-cleanup] Deleted dead state: ${path}`);
      } catch (e) {
        this.log.warn(`[r6001-cleanup] Could not delete ${path}: ${e.message}`);
      }
    } else {
      this.log.debug(`[r6001-cleanup] No mop-in-station state found for ${did}.`);
    }

    await this.extendObjectAsync(MARKER, {
      type: 'state',
      common: { name: 'r6001 mop-in-station Cleanup V1 done', type: 'boolean', role: 'indicator', write: false, read: true },
      native: {},
    });
    await this.setStateAsync(MARKER, true, true);
  }

  /**
   * One-time-per-device migration that syncs common metadata
   * (name, states, type, role, unit) from this.specMetaDict to
   * existing state objects.
   *
   * For common.states specifically the merge behavior of
   * extendObjectAsync (which recursively merges instead of
   * replacing) makes it unsuitable for pruning stale keys
   * (e.g. the old "10" entry in status.water-tank after a REMAP).
   * We therefore setObjectAsync the whole object with a freshly
   * built states-map, which cleanly replaces the field.
   *
   * Needed because _lazyCreateState only updates common when the
   * cloud actually sends a get_properties response for the
   * corresponding PIID. For infrequently-changing properties like
   * SIID 4/PIID 6 (water-tank / mop-pad presence via REMAP) this
   * may never happen in practice, leaving objects stuck with
   * pre-REMAP metadata.
   *
   * Marker: <did>.info.remapMetaSyncV2 (per-device). V1 marker
   * from an earlier version of this migration is retained but
   * ignored — the V2 pass runs regardless and correctly
   * rebuilds affected states-maps.
   *
   * See Issue #119.
   */
  async _syncRemapObjectMetadata(did) {
    const markerId = `${did}.info.remapMetaSyncV2`;
    const markerObj = await this.getObjectAsync(markerId);
    if (markerObj) return;

    const meta = this.specMetaDict[did] || {};
    const idMap = this.specPropsToIdDict[did] || {};
    let synced = 0;

    for (const key in meta) {
      const stateId = idMap[key];
      if (!stateId) continue;

      const existing = await this.getObjectAsync(stateId);
      if (!existing) continue;
      if (existing.type !== 'state') {
        this.log.debug(`[remap-sync] skipping ${stateId} (type=${existing.type})`);
        continue;
      }

      const m = meta[key];
      const common = { ...existing.common };
      let touched = false;

      if (m.nameKey) {
        common.name = I18n.getTranslatedObject(m.nameKey);
        touched = true;
      }
      if (m.stateKeys) {
        common.states = {};
        for (const k in m.stateKeys) {
          common.states[k] = I18n.translate(m.stateKeys[k]);
        }
        touched = true;
      }
      if (m.type) { common.type = m.type; touched = true; }
      if (m.role) { common.role = m.role; touched = true; }
      if (m.unit !== undefined) { common.unit = m.unit; touched = true; }

      if (!touched) continue;

      await this.setObjectAsync(stateId, { ...existing, common });
      synced++;
    }

    await this.setObjectNotExistsAsync(markerId, {
      type: 'state',
      common: {
        name: 'REMAP metadata sync v2 done',
        type: 'boolean',
        role: 'indicator',
        read: true,
        write: false,
        def: false,
      },
      native: {},
    });
    await this.setStateAsync(markerId, true, true);

    if (synced > 0) {
      this.log.info(`[remap-sync] Synced common metadata for ${synced} states (${did})`);
    }
  }

  async onReady() {
    this.setState('info.connection', false, true);
    await this._cleanupPhantomRemoteStates();
    if (this.config.interval < 0.5) {
      this.log.info('Set interval to minimum 0.5');
      this.config.interval = 0.5;
    }
    if (this.config.interval > 2147483647) {
      this.log.info('Set interval to maximum 2147483647');
      this.config.interval = 2147483647;
    }
    if (!this.config.username || !this.config.password) {
      this.log.error('Please set username and password in the instance settings');
      return;
    }
    if (!createCanvas) {
      this.log.warn('Canvas not available. Map will not be available');
    }
    this.brand = BRAND_CONFIG[this.config.cloudService || 'dreame'];
    this.rlcHeader = this.computeRlc();
    this.updateInterval = null;
    this.mowerMapInterval = null;
    this.reLoginTimeout = null;
    this.refreshTokenTimeout = null;
    this.session = {};
    this.firstStart = true;
    this._areaInfoByDid = {};
    this._areaInfoByMapId = {};
    this._loggedMissingAreaInfo = {};
    this._lastWashBaseStatus = {};
    this._waterboxRemovalTimers = {};
    this.subscribeStates('*.remote.*');
    this.subscribeStates('*.shortcuts.*.start');
    this.subscribeStates('*.status.shortcuts');
    this.subscribeStates('*.status.schedule');
    this.subscribeStates('*.schedule.*.enabled');
    this.subscribeStates('*.cleanset.*');
    this.subscribeStates('*.map.maps.*.mapName');
    this.subscribeStates('*.config.tank.*');
    this.subscribeStates('*.status.self-wash-base-status');
    this.subscribeStates('*.status.clean-water-tank-status');
    this.log.info(`Login to ${(this.config.cloudService || 'dreame').toUpperCase()} Cloud...`);
    await this.login();
    if (this.session.access_token) {
      await I18n.init(join(__dirname, 'lib'), this);
      await this.getDeviceList();
      await this.fetchSpecs();
      await this.createRemotes();
      // Load mower settings after state objects are created (ordering fix: was in getDeviceList before extendObject ran)
      for (const device of this.deviceArray) {
        if (this.isMower(device)) {
          await this.loadMowerSettings(device);
        }
      }
      // Seed status.state / status.battery-level from the device-list summary
      // BEFORE the property poll runs, so that on models whose get_properties
      // poll returns the core services (siid 2 = state, siid 3 = battery) the
      // poll value wins (it runs afterwards and overwrites). On models that do
      // not return them (e.g. dreame.vacuum.r95475) the summary value stays as
      // the baseline. specPropsToIdDict is already populated by createRemotes.
      for (const device of this.deviceArray) {
        await this._bridgeStatusSummary(device);
      }
      await this.updateDevicesViaSpec();
      // Startup-Rebuild fuer Shortcuts: get_properties liefert den aktuellen
      // Wert von status.shortcuts, aber ioBroker feuert bei setState mit
      // identischem Wert kein Change-Event, daher greift der State-Subscribe
      // beim Adapter-Restart nicht. Explizit rebuilden fuer alle Vacuums/Mower.
      for (const device of this.deviceArray) {
        if (this.isMower(device) || this.isVacuum(device)) {
          const st = await this.getStateAsync(device.did + '.status.shortcuts');
          if (st && st.val) {
            this.parseShortcuts(device.did, st.val);
          }
        }
      }
      // Startup-Rebuild fuer Termine: gleicher Grund wie bei Shortcuts (kein
      // Change-Event bei identischem Wert nach Adapter-Neustart).
      for (const device of this.deviceArray) {
        if (this.isMower(device) || this.isVacuum(device)) {
          const st = await this.getStateAsync(device.did + '.status.schedule');
          if (st && st.val) {
            this.parseSchedule(device.did, st.val);
          }
        }
      }
      await this.connectMqtt();
      this.updateInterval = this.setInterval(
        async () => {
          await this.updateDeviceStatusSummary();
          await this.updateDevicesViaSpec();
        },
        this.config.interval * 60 * 1000,
      );
      this.refreshTokenInterval = this.setInterval(
        async () => {
          await this.refreshToken();
        },
        (this.session.expires_in - 100 || 3500) * 1000,
      );
    }
  }

  computeRlc() {
    const cipher = crypto.createCipheriv('aes-128-ecb', this.brand.rlcKey, null);
    let encrypted = cipher.update('eu|en|DE', 'utf8', 'hex');
    encrypted += cipher.final('hex');
    return encrypted;
  }

  getHeaders() {
    return {
      'user-agent': 'Dart/3.2 (dart:io)',
      'dreame-meta': this.brand.meta,
      'dreame-rlc': this.rlcHeader,
      'tenant-id': this.brand.tenantId,
      host: this.brand.domain,
      authorization: this.brand.authorization,
      'content-type': 'application/json',
      ...(this.session.access_token ? { 'dreame-auth': 'bearer ' + this.session.access_token } : {}),
    };
  }

  async login() {
    await this.requestClient({
      method: 'post',
      url: `https://${this.brand.domain}/dreame-auth/oauth/token`,
      headers: {
        ...this.getHeaders(),
        'content-type': 'application/x-www-form-urlencoded',
        'dreame-auth': 'bearer',
      },
      data: {
        grant_type: 'password',
        scope: 'all',
        platform: 'IOS',
        type: 'account',
        username: this.config.username,
        password: crypto
          .createHash('md5')
          .update(this.config.password + 'RAylYC%fmSKp7%Tq')
          .digest('hex'),
        country: 'DE',
        lang: 'de',
      },
    })
      .then((response) => {
        this.log.debug('Login response: ' + JSON.stringify(response.data));
        this.session = response.data;
        this.setState('info.connection', true, true);
      })
      .catch((error) => {
        this.log.error('Login error: ' + error);
        error.response && this.log.error('Login error response: ' + JSON.stringify(error.response.data));
        this.setState('info.connection', false, true);
      });
  }
  async getDeviceList() {
    await this.requestClient({
      method: 'post',
      maxBodyLength: Infinity,
      url: `https://${this.brand.domain}/dreame-user-iot/iotuserbind/device/listV2`,
      headers: this.getHeaders(),
      data: {
        sharedStatus: 1,
        current: 1,
        size: 100,
        lang: 'de',
        timestamp: Date.now(),
      },
    })
      .then(async (response) => {
        /*
        example response:
        {
    "code": 0,
    "success": true,
    "data": {
        "page": {
            "records": [
                {
                    "id": "xxx",
                    "did": "xxxx",
                    "model": "dreame.vacuum.r2449k",
                    "ver": "4.3.9_1252",
                    "customName": "",
                    "property": "{\"iotId\":\"xxxxxxxx\",\"lwt\":1,\"mac\":\"\"}",
                    "mac": "7",
                    "vendor": "ali",
                    "master": true,
                    "masterUid": "",
                    "masterUid2UUID": null,
                    "masterName": null,
                    "permissions": "",
                    "bindDomain": "10000.mt.eu.iot.dreame.tech:19973",
                    "sharedTimes": 0,
                    "sharedStatus": 1,
                    "calltag": null,
                    "updateTime": "2024-06-07 12:03:09",
                    "lang": null,
                    "deviceInfo": {
                        "productId": "10279",
                        "categoryPath": "/lifeapps/vacuum",
                        "model": "dreame.vacuum.r2449k",
                        "remark": "",
                        "feature": "video_ali,fastCommand",
                        "videoDynamicVendor": true,
                        "defaultVendors": [
                            "ali"
                        ],
                        "scType": "WIFI",
                        "extendScType": [
                            "QR_CODE"
                        ],
                        "status": "Live",
                        "mainImage": {
                            "as": "1",
                            "caption": "1",
                            "height": 0,
                            "width": 0,
                            "imageUrl": "https://oss.iot.dreame.tech/pub/pic/000000/ali_dreame/dreame.vacuum.r2449k/9acf24adb5ca3d15341fd869f2aa985f20240311084500.png",
                            "smallImageUrl": ""
                        },
                        "popup": {
                            "as": "1",
                            "caption": "1",
                            "height": 0,
                            "width": 0,
                            "imageUrl": "https://oss.iot.dreame.tech/pub/pic/000000/ali_dreame/dreame.vacuum.r2449k/9acf24adb5ca3d15341fd869f2aa985f20240311084500.png",
                            "smallImageUrl": ""
                        },
                        "icon": {
                            "as": "1",
                            "caption": "1",
                            "height": 0,
                            "width": 0,
                            "imageUrl": "https://oss.iot.dreame.tech/pub/pic/000000/ali_dreame/dreame.vacuum.r2449k/9acf24adb5ca3d15341fd869f2aa985f20240311084500.png",
                            "smallImageUrl": ""
                        },
                        "overlook": {
                            "as": "1",
                            "caption": "1",
                            "height": 0,
                            "width": 0,
                            "imageUrl": "https://oss.iot.dreame.tech/pub/pic/000000/ali_dreame/dreame.vacuum.r2449k/9acf24adb5ca3d15341fd869f2aa985f20240311084500.png",
                            "smallImageUrl": ""
                        },
                        "images": [],
                        "extensionId": "1228",
                        "updatedAt": "1711721850712",
                        "createdAt": "1705565151025",
                        "releaseAt": "1710848634605",
                        "quickConnectStatus": -1,
                        "quickConnects": {},
                        "permit": "video",
                        "firmwareDevelopType": "SINGLE_PLATFORM",
                        "bindType": "",
                        "displayName": "X40 Ultra Complete",
                        "liveKeyDefine": {},
                        "qaKeyDefine": {}
                    },
                    "online": true,
                    "latestStatus": 21,
                    "battery": 100,
                    "videoStatus": "{\"operType\":\"end\",\"operation\":\"monitor\",\"result\":0,\"status\":0}",
                    "region": null,
                    "featureCode": -1,
                    "featureCode2": 31,
                    "keyDefine": {
                        "ver": 1,
                        "url": "https://cnbj2.fds.api.xiaomi.com/000000-public/file/54587b0364cdd763deba93a974ef5aa05cbe7dcc_dreame.vacuum.r2449k_iotKeyValue_translate_1.json"
                    }
                }
            ],
            "total": "1",
            "size": "100",
            "current": "1",
            "orders": [],
            "optimizeCountSql": true,
            "hitCount": false,
            "searchCount": true,
            "pages": "1"
        }
    },
    "msg": "操作成功"
}
        */
        this.log.debug('Device list response: ' + JSON.stringify(response.data));

        if (
          response.data.code == '0' &&
          response.data &&
          response.data.data &&
          response.data.data.page &&
          response.data.data.page.records
        ) {
          this.deviceArray = response.data.data.page.records;
          for (const device of this.deviceArray) {
            await this.extendObject(device.did, {
              type: 'device',
              common: {
                name: device.customName || device.deviceInfo?.displayName || device.model,
                // Links the device to its reachability state so Admin and VIS
                // render the status indicator on the device itself.
                statusStates: { onlineId: `${this.namespace}.${device.did}.info.online` },
              },
              native: {},
            });
            await this.extendObject(device.did + '.info', {
              type: 'channel',
              common: { name: 'Information' },
              native: {},
            });
            await this.extendObject(device.did + '.info.online', {
              type: 'state',
              common: {
                name: 'Device reachable',
                type: 'boolean',
                role: 'indicator.reachable',
                read: true,
                write: false,
                def: false,
              },
              native: {},
            });
            if (isSF25(device)) {
              this.json2iob.parse(device.did + '.general', device, { channelName: 'General Updated at Start' });
              continue;
            }
            this.extendObject(device.did + '.map', {
              type: 'channel',
              common: {
                name: 'Map and map related controls',
              },
              native: {},
            });
            if (device.keyDefine) {
              const iotKeyValue = await this.requestClient({
                method: 'get',
                url: device.keyDefine.url,
              })
                .then((response) => {
                  this.log.debug('iotKeyValue response: ' + JSON.stringify(response.data));
                  return response.data;
                })
                .catch((error) => {
                  this.log.error('iotKeyValue error: ' + error);
                  error.response &&
                    this.log.error('iotKeyValue error response: ' + JSON.stringify(error.response.data));
                });
              /*{
            "keyDefine": {
              "2.1": {
                "de": {
                  "1": "Reinigung"}},
            "ver": 1,
            "model": "dreame.vacuum.r2449k",
            "hash": "54587b0364cdd763deba93a974ef5aa05cbe7dcc"
          }*/

              if (iotKeyValue && iotKeyValue.keyDefine) {
                //replace dot in id with - and select en language

                for (const key in iotKeyValue.keyDefine) {
                  if (Object.hasOwnProperty.call(iotKeyValue.keyDefine, key)) {
                    const element = iotKeyValue.keyDefine[key];
                    if (element['en'] && element['en'] !== 'null') {
                      this.log.debug('Device: ' + JSON.stringify(device));
                      this.log.debug(`Set ${device.did}.${key.replace(/\./g, '-')} to ${element['en']}`);
                      if (!this.states[device.did]) {
                        this.states[device.did] = {};
                      }
                      this.states[device.did][key.replace(/\./g, '-')] = element['en'];
                    }
                  }
                }
              }
            }
            const deviceType = this.getDeviceType(device);
            if (!this.states[device.did]) {
              this.states[device.did] = {};
            }
            if (!this.states[device.did]['2-1'] && DEVICE_STATUS_STATES[deviceType]) {
              this.states[device.did]['2-1'] = DEVICE_STATUS_STATES[deviceType];
              this.log.info(`Using local status states for ${device.model} (type: ${deviceType})`);
            }
            this.json2iob.parse(device.did + '.general', device, {
              states: { latestStatus: this.states[device.did] },
              channelName: 'General Updated at Start',
            });
            if (this.isMower(device)) {
              await this.getMowerMap(device);
              await this.loadMowerHistory(device);
              const dockState = await this.getStateAsync(device.did + '.status.dock-position');
              if (dockState && dockState.val) {
                try {
                  this.mowerDockPos = this.mowerDockPos || {};
                  this.mowerDockPos[String(device.did)] = JSON.parse(String(dockState.val));
                } catch (e) {
                  /* ignore */
                }
              }
            } else {
              await this.getMap(device, true);
            }
          }
          // This list feeds the robot/map widgets, which do not support FWD devices.
          const deviceInfoList = this.deviceArray.filter((d) => !isSF25(d)).map((d) => ({
            did: String(d.did),
            name: d.customName || (d.deviceInfo && d.deviceInfo.displayName) || d.model,
            typ: this.isMower(d) ? 'mower' : 'vacuum',
          }));
          await this.setStateAsync('info.devices', JSON.stringify(deviceInfoList), true);
          // Separate list for the SF25-aware tab; legacy robot widgets keep their robot-only list.
          const sf25Devices = this.deviceArray.filter(isSF25).map((d) => ({
            did: String(d.did),
            name: d.customName || (d.deviceInfo && d.deviceInfo.displayName) || d.model,
            typ: 'fwd',
          }));
          await this.setStateAsync('info.sf25Devices', JSON.stringify(sf25Devices), true);
        } else {
          this.log.error('No Devices found: ' + JSON.stringify(response.data));
        }
      })
      .catch((error) => {
        this.log.error('Device list error: ' + error);
        error.response && this.log.error('Device list error response: ' + JSON.stringify(error.response.data));
        this.log.error(error.stack);
      });
  }

  // Mirror the device-list summary (latestStatus code + battery %) into
  // status.state / status.battery-level. Newer vacuum models (e.g.
  // dreame.vacuum.r95475) do not return the core services (siid 2 = robot
  // state, siid 3 = battery) via the periodic get_properties poll — those only
  // arrive via MQTT when they change, so the states would stay null while the
  // robot is idle. The listV2 device summary always carries the current
  // values, so mirror them as a baseline (an actual poll/MQTT value overwrites
  // this because the poll runs afterwards / MQTT is realtime).
  async _bridgeStatusSummary(record) {
    if (isSF25(record)) return; // COMM_MCU properties must be read via RPC.
    if (!record || this.isMower(record)) return;
    const did = String(record.did);
    if (record.latestStatus != null) {
      await this._lazyCreateState(did, 2, 1, record.latestStatus);
    }
    if (record.battery != null) {
      await this._lazyCreateState(did, 3, 1, record.battery);
    }
  }

  async updateDeviceStatusSummary() {
    await this.requestClient({
      method: 'post',
      maxBodyLength: Infinity,
      url: `https://${this.brand.domain}/dreame-user-iot/iotuserbind/device/listV2`,
      headers: this.getHeaders(),
      data: { sharedStatus: 1, current: 1, size: 100, lang: 'de', timestamp: Date.now() },
    })
      .then(async (response) => {
        const records =
          response && response.data && response.data.data && response.data.data.page
            ? response.data.data.page.records
            : null;
        if (!Array.isArray(records)) return;
        for (const record of records) {
          await this._bridgeStatusSummary(record);
        }
      })
      .catch((error) => {
        this.log.debug('updateDeviceStatusSummary failed: ' + (error && error.message));
      });
  }

  /**
   * Feed a request outcome into the reachability tracker. Writes
   * <did>.info.online and logs exactly once per transition, so a device that is
   * unreachable for hours produces one line instead of one per failed request.
   *
   * @param {object} device device record from the device list
   * @param {boolean} reachable whether the device answered the request
   */
  async _updateReachability(device, reachable) {
    if (!device || device.did === undefined) return;
    const previous = this.reachability.isOnline(device.did);
    const changed = reachable
      ? this.reachability.recordSuccess(device.did)
      : this.reachability.recordFailure(device.did);
    if (!changed) return;
    await this.setStateAsync(`${device.did}.info.online`, reachable, true).catch(() => undefined);
    const label = `${device.customName || (device.deviceInfo && device.deviceInfo.displayName) || device.model} (${device.did})`;
    if (!reachable) {
      this.log.warn(`Device ${label} is not reachable — it will be retried with the next update`);
    } else if (previous === false) {
      // Only a real recovery is worth a line. The first result after a start is
      // just the initial determination and would otherwise announce "reachable
      // again" on every restart, without the device ever having been away.
      this.log.info(`Device ${label} is reachable again`);
    }
  }

  async fetchSpecs() {
    if (this.deviceArray.every(isSF25)) return;
    this.log.info('Fetching Specs');
    const allDevices = await this.requestClient({
      url: 'https://miot-spec.org/miot-spec-v2/instances?status=all',
    }).catch((error) => {
      this.log.error('failing to get all devices');
      this.log.error(error);
      error.response && this.log.error(JSON.stringify(error.response.data));
    });

    if (!allDevices || !allDevices.data || !allDevices.data.instances) {
      this.log.warn('Could not fetch device specs from miot-spec.org — using fallback spec for all devices');
      for (const device of this.deviceArray) {
        if (isSF25(device)) continue;
        device.spec_type = 'urn:miot-spec-v2:device:vacuum:0000A006:dreame-r2320:1';
      }
      return;
    }

    const specs = [];
    for (const device of this.deviceArray) {
      if (isSF25(device)) continue;
      const type = allDevices.data.instances
        .filter((obj) => {
          return obj.model === device.model && obj.status === 'released';
        })
        .map((obj) => {
          return obj.type;
        });
      if (type.length === 0) {
        if (this.isMower(device)) {
          this.log.info(`No mower spec found for ${device.model}, using vacuum spec as base`);
        } else {
          this.log.info(`No spec found for ${device.model}, using default vacuum spec`);
        }
        type[0] = 'urn:miot-spec-v2:device:vacuum:0000A006:dreame-r2320:1';
      }
      device.spec_type = type[0];
      specs.push(type[0]);
    }
    await this.requestClient({
      method: 'post',
      url: 'https://miot-spec.org/miot-spec-v2/instance',
      data: {
        urns: specs,
      },
    })
      .then(async (res) => {
        this.specs = res.data;
      })
      .catch((error) => {
        this.log.error(error);
        error.response && this.log.error(JSON.stringify(error.response.data));
      });
  }
  async createRemotes() {
    for (const device of this.deviceArray) {
      if (isSF25(device)) {
        await this.sf25.createSF25Remotes(device);
        continue;
      }
      if (this.specs[device.spec_type]) {
        this.log.debug(JSON.stringify(this.specs[device.spec_type]));
        await this.extractRemotesFromSpec(device);
      }
      const remoteArray = this.remoteCommands[device.model] || [];
      for (const remote of remoteArray) {
        await this.extendObject(device.did + '.remotePlugins', {
          type: 'channel',
          common: {
            name: 'Remote Controls extracted from Plugin definition',
            desc: 'Not so reliable alternative remotes',
          },
          native: {},
        });
        await this.extendObject(device.did + '.remotePlugins.customCommand', {
          type: 'state',
          common: {
            name: 'Send Custom command via Plugin',
            type: 'mixed',
            role: 'state',
            def: 'set_level_favorite,16',
            write: true,
            read: true,
          },
          native: {},
        });
        let name = remote;
        let params = '';
        if (typeof remote === 'object') {
          name = remote.type;
          params = remote.params;
        }
        try {
          await this.extendObject(device.did + '.remotePlugins.' + name, {
            type: 'state',
            common: {
              name: name + ' ' + params || '',
              type: 'mixed',
              role: 'state',
              def: false,
              write: true,
              read: true,
            },
            native: {},
          });
        } catch (error) {
          this.log.error(error);
        }
      }
    }
  }
  async createMowerRemotes(device) {
    const did = device.did;
    this.log.info(`Creating mower-specific states for ${device.model}`);

    // SIID 2 (Mower Service) + SIID 3 (Battery): lazy-created via spec system.
    // Further SIIDs will be migrated here as Mower Bereich 1 progresses.
    const { buildMowerLookup } = require('./lib/specs/mower-index');
    const mowerLookup = buildMowerLookup(did);
    Object.assign(this.specPropsToIdDict[did], mowerLookup.propsToId);
    this.specMetaDict[did] = {};
    Object.assign(this.specMetaDict[did], mowerLookup.metaMap);
    this.specStatusDict[did].push(...mowerLookup.statusList);

    const statusStates = [
      // SIID 2 (Mower Service), SIID 3 (Battery), SIID 4 (Work Extend),
      // SIID 5 (RTK/GPS), SIID 8 (Schedule), SIID 12 (Statistics):
      // all lazy-created via spec system (buildMowerLookup above).
      // getCFG / AutoSwitch / PRE / CMS states (no siid/piid) remain hardcoded
      // until Mower Bereich 2 migration.
      //
      // getCFG Settings (kein siid/piid, befüllt via loadMowerSettings)
      {
        id: 'rain-protection',
        name: 'Rain Protection (WRP)',
        type: 'string',
        role: 'json',
        desc: '[enabled, wait_hours, sensitivity]',
      },
      { id: 'frost-protection', name: 'Frost Protection (FDP)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      {
        id: 'low-speed',
        name: 'Low Speed Night (LOW)',
        type: 'string',
        role: 'json',
        desc: '[enabled, start_min, end_min]',
      },
      {
        id: 'dnd-settings',
        name: 'Do Not Disturb (DND)',
        type: 'string',
        role: 'json',
        desc: '[enabled, start_min, end_min]',
      },
      { id: 'child-lock-cfg', name: 'Child Lock (CLS)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      {
        id: 'battery-config',
        name: 'Battery Config (BAT)',
        type: 'string',
        role: 'json',
        desc: '[return%, max%, charge_enabled, ?, start_min, end_min]',
      },
      { id: 'volume', name: 'Volume (VOL)', type: 'number', role: 'value', unit: '%' },
      {
        id: 'headlight',
        name: 'Headlight (LIT)',
        type: 'string',
        role: 'json',
        desc: '[enabled, start_min, end_min, l1, l2, l3, l4]',
      },
      {
        id: 'ai-obstacle-cfg',
        name: 'AI Obstacle Avoidance (AOP)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      {
        id: 'camera-config',
        name: 'Camera/Recording (REC)',
        type: 'string',
        role: 'json',
        desc: '[enabled, sensitivity, mode, report, ...]',
      },
      { id: 'anti-theft', name: 'Anti-Theft (STUN)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      { id: 'auto-task-adj', name: 'Auto Task Adjustment (ATA)', type: 'string', role: 'json', desc: '[0, 0, 0]' },
      { id: 'path-display', name: 'Path Display (PATH)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      { id: 'weather-ref', name: 'Weather Forecast Ref (WRF)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      { id: 'grass-protection', name: 'Grass Protection (PROT)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      {
        id: 'blade-hours',
        name: 'Blade Hours (CMS)',
        type: 'number',
        role: 'value',
        unit: 'h',
        desc: 'Klingen-Betriebsstunden (max 100h)',
      },
      {
        id: 'blade-health',
        name: 'Blade Health (CMS)',
        type: 'number',
        role: 'value',
        unit: '%',
        desc: 'Klingen-Zustand 0-100%',
      },
      {
        id: 'brush-hours',
        name: 'Brush Hours (CMS)',
        type: 'number',
        role: 'value',
        unit: 'h',
        desc: 'Bürsten-Betriebsstunden (max 500h)',
      },
      {
        id: 'brush-health',
        name: 'Brush Health (CMS)',
        type: 'number',
        role: 'value',
        unit: '%',
        desc: 'Bürsten-Zustand 0-100%',
      },
      {
        id: 'robot-maintenance-hours',
        name: 'Robot Maintenance Hours (CMS)',
        type: 'number',
        role: 'value',
        unit: 'h',
        desc: 'Roboter-Wartungsstunden (max 60h)',
      },
      {
        id: 'robot-maintenance-health',
        name: 'Robot Maintenance Health (CMS)',
        type: 'number',
        role: 'value',
        unit: '%',
        desc: 'Roboter-Wartungs-Zustand 0-100%',
      },
      // AutoSwitch (4-50 JSON parsed, kein siid/piid)
      {
        id: 'collision-avoidance',
        name: 'Collision Avoidance (LessColl)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      { id: 'fill-light', name: 'Fill Light (FillinLight)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      {
        id: 'clean-genius',
        name: 'CleanGenius (SmartHost)',
        type: 'number',
        role: 'value',
        desc: '0=Off, 1=Routine, 2=Deep',
      },
      {
        id: 'cleaning-route',
        name: 'Cleaning Route (CleanRoute)',
        type: 'number',
        role: 'value',
        desc: '1=Standard, 2=Intensiv, 3=Deep, 4=Quick',
      },
      {
        id: 'wider-corner',
        name: 'Wider Corner Coverage (MeticulousTwist)',
        type: 'number',
        role: 'value',
        desc: '0=Off, 1=HighFreq, 7=LowFreq',
      },
      {
        id: 'floor-direction',
        name: 'Floor Direction Cleaning (MaterialDirectionClean)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      {
        id: 'pet-focused',
        name: 'Pet Focused Cleaning (PetPartClean)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      { id: 'auto-charging', name: 'Auto Charging (SmartCharge)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      // PRE Mähpräferenzen (getCFG, kein siid/piid)
      {
        id: 'cutting-height',
        name: 'Cutting Height (PRE)',
        type: 'number',
        role: 'value',
        unit: 'mm',
        desc: 'Schnitthöhe',
      },
      {
        id: 'obstacle-distance-cfg',
        name: 'Obstacle Distance (PRE)',
        type: 'number',
        role: 'value',
        unit: 'mm',
        desc: 'Hindernisabstand',
      },
      { id: 'mow-mode', name: 'Mow Mode (PRE)', type: 'number', role: 'value', desc: '0=Standard, 1=Effizient' },
      { id: 'direction-change', name: 'Direction Change (PRE)', type: 'number', role: 'value', desc: '0=auto, 1=aus' },
      { id: 'edge-mowing', name: 'Edge Mowing (PRE)', type: 'number', role: 'value', desc: '0=aus, 1=an' },
      { id: 'edge-detection', name: 'Edge Detection (PRE)', type: 'number', role: 'value', desc: '0=aus, 1=an' },
    ];

    // SIID 4 (4-21/22/23/26/27), SIID 5 (5-1/2/3), SIID 8 (8-1/2):
    // writable states now in spec system (mower-work, mower-nav, mower-sched).
    const remoteStates = [];

    // Plugin SET commands via action channel (siid:2 aiid:50, m:'s')
    // Format: {m:'s', t:cfgKey, d:{value:X}} or d:{value:X, time:Y, ...}
    const cfgRemotes = [
      {
        id: 'set-rain-protection',
        name: 'Set Rain Protection (WRP)',
        cfgKey: 'WRP',
        type: 'string',
        role: 'json',
        desc: '{"value":1,"time":8,"sen":0} oder {"value":0}',
      },
      {
        id: 'set-frost-protection',
        name: 'Set Frost Protection (FDP)',
        cfgKey: 'FDP',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-low-speed',
        name: 'Set Low Speed Night (LOW)',
        cfgKey: 'LOW',
        type: 'string',
        role: 'json',
        desc: '{"value":1,"time":[1200,480]} oder {"value":0}',
      },
      {
        id: 'set-dnd',
        name: 'Set Do Not Disturb (DND)',
        cfgKey: 'DND',
        type: 'string',
        role: 'json',
        desc: '{"value":1,"time":[1200,480]} oder {"value":0}',
      },
      {
        id: 'set-child-lock',
        name: 'Set Child Lock (CLS)',
        cfgKey: 'CLS',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-volume',
        name: 'Set Volume (VOL)',
        cfgKey: 'VOL',
        type: 'number',
        role: 'level.volume',
        desc: '0-100',
      },
      {
        id: 'set-ai-obstacle',
        name: 'Set AI Obstacle (AOP)',
        cfgKey: 'AOP',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-anti-theft',
        name: 'Set Anti-Theft (STUN)',
        cfgKey: 'STUN',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-headlight',
        name: 'Set Headlight (LIT)',
        cfgKey: 'LIT',
        type: 'string',
        role: 'json',
        desc: '{"value":1,"time":[480,1200],"light":[1,1,1,1],"fill":0}',
      },
      {
        id: 'set-path-display',
        name: 'Set Path Display (PATH)',
        cfgKey: 'PATH',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-grass-protection',
        name: 'Set Grass Protection (PROT)',
        cfgKey: 'PROT',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'reset-consumables',
        name: 'Reset Consumables (CMS)',
        cfgKey: 'CMS',
        type: 'string',
        role: 'json',
        desc: '{"value":[0,brush,robot]} — auf 0 gesetzte Werte werden zurückgesetzt',
      },
      {
        id: 'reset-blade',
        name: 'Reset Blade Hours',
        cfgKey: 'CMS',
        resetIndex: 0,
        type: 'boolean',
        role: 'button',
        desc: 'Klingen-Betriebsstunden zurücksetzen (max 6000 min / 100h)',
      },
      {
        id: 'reset-brush',
        name: 'Reset Brush Hours',
        cfgKey: 'CMS',
        resetIndex: 1,
        type: 'boolean',
        role: 'button',
        desc: 'Bürsten-Betriebsstunden zurücksetzen (max 30000 min / 500h)',
      },
      {
        id: 'reset-robot-maintenance',
        name: 'Reset Robot Maintenance',
        cfgKey: 'CMS',
        resetIndex: 2,
        type: 'boolean',
        role: 'button',
        desc: 'Roboter-Wartungsstunden zurücksetzen (max 3600 min / 60h)',
      },
      {
        id: 'find-robot',
        name: 'Find Robot',
        cfgKey: null,
        actionOp: 9,
        type: 'boolean',
        role: 'button',
        desc: 'Roboter suchen (Ton abspielen)',
      },
      {
        id: 'lock-robot',
        name: 'Lock Robot',
        cfgKey: null,
        actionOp: 12,
        type: 'boolean',
        role: 'button',
        desc: 'Roboter sperren',
      },
      // AutoSwitch (set_properties siid:4 piid:50)
      {
        id: 'set-collision-avoidance',
        name: 'Set Collision Avoidance',
        autoSwitchKey: 'LessColl',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-fill-light',
        name: 'Set Fill Light',
        autoSwitchKey: 'FillinLight',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-clean-genius',
        name: 'Set CleanGenius',
        autoSwitchKey: 'SmartHost',
        type: 'number',
        role: 'level',
        desc: '0=Off, 1=Routine, 2=Deep',
      },
      {
        id: 'set-cleaning-route',
        name: 'Set Cleaning Route',
        autoSwitchKey: 'CleanRoute',
        type: 'number',
        role: 'value',
        desc: '1=Standard, 2=Intensiv, 3=Deep, 4=Quick',
      },
      {
        id: 'set-auto-charging',
        name: 'Set Auto Charging',
        autoSwitchKey: 'SmartCharge',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      // PRE (read-modify-write via getCFG)
      {
        id: 'set-cutting-height',
        name: 'Set Cutting Height (mm)',
        cfgKey: 'PRE',
        preIndex: 2,
        type: 'number',
        role: 'value',
        desc: 'Schnitthöhe in mm',
      },
      {
        id: 'set-mow-mode',
        name: 'Set Mow Mode',
        cfgKey: 'PRE',
        preIndex: 1,
        type: 'number',
        role: 'value',
        desc: '0=Standard, 1=Effizient',
      },
      {
        id: 'set-edge-mowing',
        name: 'Set Edge Mowing',
        cfgKey: 'PRE',
        preIndex: 9,
        type: 'boolean',
        role: 'switch',
        desc: '0=aus, 1=an',
      },
      {
        id: 'set-edge-detection',
        name: 'Set Edge Detection',
        cfgKey: 'PRE',
        preIndex: 8,
        type: 'boolean',
        role: 'switch',
        desc: '0=aus, 1=an',
      },
      {
        id: 'set-direction-change',
        name: 'Set Direction Change',
        cfgKey: 'PRE',
        preIndex: 5,
        type: 'boolean',
        role: 'switch',
        desc: '0=auto, 1=aus',
      },
      // Mower start-mow actions (m:a p:0 o:N) — reverse-engineered from Dreame mower plugin.
      // mowAction encodes the o-code + how to build the "d" payload:
      //   dTemplate: null  → no payload (button)
      //   dTemplate: 'region' → parse state.val as CSV/JSON of zone IDs, wrap as {region:[...]}
      //   dTemplate: 'idx'    → parse state.val as int, wrap as {idx:N}
      //   dTemplate: 'raw'    → parse state.val as JSON, pass through as d
      {
        id: 'mow-all',
        name: 'Mow All Areas',
        mowAction: { o: 100, dTemplate: null },
        type: 'boolean',
        role: 'button',
        desc: 'Alle Bereiche mähen (globalMower)',
      },
      {
        id: 'mow-plan',
        name: 'Mow According to Plan',
        mowAction: { o: 104, dTemplate: null },
        type: 'boolean',
        role: 'button',
        desc: 'Nach gespeichertem Plan mähen (planMower)',
      },
      {
        id: 'mow-obstacle-scan',
        name: 'Obstacle Scan',
        mowAction: { o: 105, dTemplate: null },
        type: 'boolean',
        role: 'button',
        desc: 'Hinderniserkennungslauf (obstacleMower)',
      },
      {
        id: 'mow-zone',
        name: 'Mow Selected Zones',
        mowAction: { o: 102, dTemplate: 'region' },
        type: 'string',
        role: 'text',
        desc: 'Zone-IDs als CSV "1,3" oder JSON "[1,3]" — IDs aus mower.map.slot*.zone*',
      },
      {
        id: 'mow-edge',
        name: 'Mow Edge (Contour)',
        mowAction: { o: 101, dTemplate: 'raw' },
        type: 'string',
        role: 'json',
        desc: 'JSON: {"edge":[[x1,y1],[x2,y2],...]}',
      },
      {
        id: 'mow-spot',
        name: 'Mow Spot Area',
        mowAction: { o: 103, dTemplate: 'raw' },
        type: 'string',
        role: 'json',
        desc: 'JSON: {"area":{...}}',
      },
      {
        id: 'mow-change-map',
        name: 'Switch Active Map',
        mowAction: { o: 200, dTemplate: 'idx' },
        type: 'number',
        role: 'value',
        desc: 'Kartenindex (0-basiert)',
      },
    ];

    const actionStates = [
      { id: 'start-mow', name: 'Start Mowing (5-1)', siid: 2, aiid: 1, in: [] },
      { id: 'stop-mow', name: 'Stop Mowing (5-2)', siid: 2, aiid: 2, in: [] },
      { id: 'pause-mow', name: 'Pause Mowing (5-4)', siid: 2, aiid: 4, in: [] },
      { id: 'start-charge', name: 'Return to Dock (5-3)', siid: 5, aiid: 3, in: [] },
      { id: 'start-mow-ext', name: 'Start Custom Mow (4-1)', siid: 4, aiid: 1, in: [10, 1] },
      { id: 'clear-warning', name: 'Clear Warning (4-3)', siid: 4, aiid: 3, in: [] },
    ];

    await this.extendObject(did + '.status', { type: 'channel', common: { name: 'Mower Status' }, native: {} });
    await this.extendObject(did + '.remote', { type: 'channel', common: { name: 'Mower Remote' }, native: {} });

    for (const s of statusStates) {
      const path = `${did}.status.${s.id}`;
      await this.extendObject(path, {
        type: 'state',
        common: /** @type {any} */ ({
          name: I18n.translate(`mower.status.${s.id}`) || s.name,
          type: s.type,
          role: s.role,
          read: true,
          write: false,
          unit: s.unit || '',
          ...(s.states ? { states: s.states } : {}),
          ...(s.desc ? { desc: s.desc } : {}),
        }),
        native: { siid: s.siid, piid: s.piid, did: did },
      });
      if (s.siid && s.piid) {
        this.specPropsToIdDict[did][`${s.siid}-${s.piid}`] = path;
        this.specStatusDict[did].push({ did: did, siid: s.siid, code: 0, piid: s.piid, updateTime: 0 });
      }
    }

    for (const r of remoteStates) {
      const path = `${did}.remote.${r.id}`;
      await this.extendObject(path, {
        type: 'state',
        common: { name: r.name, type: r.type, role: r.role, read: true, write: true },
        native: { siid: r.siid, piid: r.piid, did: did },
      });
      this.specPropsToIdDict[did][`${r.siid}-${r.piid}`] = path;
    }

    for (const c of cfgRemotes) {
      const path = `${did}.remote.${c.id}`;
      await this.extendObject(path, {
        type: 'state',
        common: /** @type {any} */ ({
          name: I18n.translate(`mower.remote.${c.id}`) || c.name,
          type: c.type,
          role: c.role,
          read: true,
          write: true,
          ...(c.desc ? { desc: c.desc } : {}),
        }),
        native: {
          cfgKey: c.cfgKey,
          actionOp: c.actionOp,
          resetIndex: c.resetIndex,
          preIndex: c.preIndex,
          autoSwitchKey: c.autoSwitchKey,
          mowAction: c.mowAction,
          did: did,
        },
      });
    }

    for (const a of actionStates) {
      const path = `${did}.remote.${a.id}`;
      const isButton = a.in.length === 0;
      await this.extendObject(path, {
        type: 'state',
        common: isButton
          ? { name: a.name, type: 'boolean', role: 'button', read: false, write: true }
          : { name: a.name, type: 'string', role: 'text', read: true, write: true, def: JSON.stringify(a.in) },
        native: { siid: a.siid, aiid: a.aiid, did: did },
      });
      this.specActionsToIdDict[did][`${a.siid}-${a.aiid}`] = path;
    }

    await this.extendObject(`${did}.remote.fetchMap`, {
      type: 'state',
      common: { name: 'Fetch Mower Map', type: 'boolean', role: 'button', read: false, write: true },
      native: {},
    });
    await this.extendObject(`${did}.remote.customCommand`, {
      type: 'state',
      common: { name: 'Send Custom Command', type: 'string', role: 'text', read: true, write: true },
      native: {},
    });
    await this.extendObject(`${did}.remote.generate-3dmap`, {
      type: 'state',
      common: { name: 'Generate 3D LIDAR Map', type: 'boolean', role: 'button', read: false, write: true },
      native: {},
    });
    await this.extendObject(`${did}.status.3dmap-url`, {
      type: 'state',
      common: { name: '3D Map Download URL', type: 'string', role: 'text.url', read: true, write: false, def: '' },
      native: {},
    });
    await this.extendObject(`${did}.status.3dmap-progress`, {
      type: 'state',
      common: {
        name: '3D Map Generation Progress (2-54)',
        type: 'number',
        role: 'value',
        read: true,
        write: false,
        unit: '%',
        def: 0,
      },
      native: {},
    });
    this.specPropsToIdDict[did]['2-54'] = `${did}.status.3dmap-progress`;

    await this.extendObject(`${did}.remote.request-wifi-map`, {
      type: 'state',
      common: { name: 'Request WiFi Signal Map', type: 'boolean', role: 'button', read: false, write: true },
      native: {},
    });
    await this.extendObject(`${did}.map.wifiMapImage`, {
      type: 'state',
      common: { name: 'WiFi Heatmap Image', type: 'string', role: 'state', read: true, write: false },
      native: {},
    });

    this.log.info(
      `Mower states created: ${statusStates.length} status, ${remoteStates.length} remote, ${actionStates.length} actions`,
    );
  }
  async createVacuumRemotes(device) {
    const did = device.did;
    this.log.info(`Creating vacuum-specific states for ${device.model}`);

    // Pilot: SIID 2, 3, 4 — aufgebaut via lib/specs, States werden lazy erstellt
    const { buildVacuumLookup } = require('./lib/specs/index');
    const { getModelFamily, applyModelOverrides } = require('./lib/specs/model-overrides');
    const lookup = buildVacuumLookup(did);
    Object.assign(this.specPropsToIdDict[did], lookup.propsToId);
    this.specMetaDict[did] = lookup.metaMap;
    this.specStatusDict[did] = lookup.statusList;

    const statusStates = [
      // SIID 2 - Robot Cleaner
      {
        id: 'state',
        name: 'Robot State (2-1)',
        siid: 2,
        piid: 1,
        type: 'number',
        role: 'value',
        states: DEVICE_STATUS_STATES.vacuum,
      },
      { id: 'error', name: 'Error Code (2-2)', siid: 2, piid: 2, type: 'number', role: 'value' },
      // SIID 3 - Battery
      {
        id: 'battery-level',
        name: 'Battery Level (3-1)',
        siid: 3,
        piid: 1,
        type: 'number',
        role: 'value.battery',
        unit: '%',
      },
      {
        id: 'charging-status',
        name: 'Charging Status (3-2)',
        siid: 3,
        piid: 2,
        type: 'number',
        role: 'value',
        states: { 1: 'Charging', 2: 'Not charging', 3: 'Charging completed', 5: 'Return to charge' },
      },
      { id: 'off-peak-charging', name: 'Off-Peak Charging (3-3)', siid: 3, piid: 3, type: 'string', role: 'json' },
      // SIID 4 - Vacuum Extend (core)
      {
        id: 'status',
        name: 'Cleaning Status (4-1)',
        siid: 4,
        piid: 1,
        type: 'number',
        role: 'value',
        states: {
          0: 'Idle',
          1: 'Paused',
          2: 'Cleaning',
          3: 'Back home',
          4: 'Part cleaning',
          5: 'Follow wall',
          6: 'Charging',
          7: 'OTA',
          10: 'Power off',
          12: 'Error',
          13: 'Remote control',
          14: 'Sleeping',
          17: 'Standby',
          18: 'Segment cleaning',
          19: 'Zone cleaning',
          20: 'Spot cleaning',
          21: 'Fast mapping',
          22: 'Cruising path',
          23: 'Cruising point',
          24: 'Summon clean',
          25: 'Shortcut',
          26: 'Person follow',
        },
      },
      {
        id: 'cleaning-time',
        name: 'Cleaning Time (4-2)',
        siid: 4,
        piid: 2,
        type: 'number',
        role: 'value',
        unit: 'min',
      },
      { id: 'cleaned-area', name: 'Cleaned Area (4-3)', siid: 4, piid: 3, type: 'number', role: 'value', unit: 'm²' },
      {
        id: 'water-tank',
        name: 'Water Tank (4-6)',
        siid: 4,
        piid: 6,
        type: 'number',
        role: 'value',
        states: { 0: 'Not installed', 1: 'Installed', 10: 'Mop installed' },
      },
      {
        id: 'task-status',
        name: 'Task Status (4-7)',
        siid: 4,
        piid: 7,
        type: 'number',
        role: 'value',
        states: {
          0: 'Completed',
          1: 'Auto cleaning',
          2: 'Zone cleaning',
          3: 'Segment cleaning',
          4: 'Spot cleaning',
          5: 'Fast mapping',
          6: 'Auto paused',
          7: 'Zone paused',
          8: 'Segment paused',
          9: 'Spot paused',
        },
      },
      { id: 'serial-number', name: 'Serial Number (4-14)', siid: 4, piid: 14, type: 'string', role: 'text' },
      {
        id: 'mop-cleaning-remainder',
        name: 'Mop Cleaning Remainder (4-16)',
        siid: 4,
        piid: 16,
        type: 'number',
        role: 'value',
      },
      { id: 'cleaning-paused', name: 'Cleaning Paused (4-17)', siid: 4, piid: 17, type: 'number', role: 'value' },
      { id: 'faults', name: 'Faults (4-18)', siid: 4, piid: 18, type: 'string', role: 'text' },
      { id: 'nation-matched', name: 'Nation Matched (4-19)', siid: 4, piid: 19, type: 'string', role: 'text' },
      { id: 'relocation-status', name: 'Relocation Status (4-20)', siid: 4, piid: 20, type: 'number', role: 'value' },
      {
        id: 'self-wash-base-status',
        name: 'Self-Wash Base Status (4-25)',
        siid: 4,
        piid: 25,
        type: 'number',
        role: 'value',
      },
      { id: 'upload-map', name: 'Upload Map (4-24)', siid: 4, piid: 24, type: 'number', role: 'value' },
      { id: 'warn-status', name: 'Warning Status (4-35)', siid: 4, piid: 35, type: 'number', role: 'value' },
      { id: 'low-water-warning', name: 'Low Water Warning (4-41)', siid: 4, piid: 41, type: 'number', role: 'value' },
      { id: 'scheduled-clean', name: 'Scheduled Clean (4-47)', siid: 4, piid: 47, type: 'number', role: 'value' },
      { id: 'shortcuts', name: 'Shortcuts (4-48)', siid: 4, piid: 48, type: 'string', role: 'json' },
      {
        id: 'intelligent-recognition',
        name: 'Intelligent Recognition (4-49)',
        siid: 4,
        piid: 49,
        type: 'number',
        role: 'value',
      },
      {
        id: 'auto-switch-settings',
        name: 'Auto Switch Settings (4-50)',
        siid: 4,
        piid: 50,
        type: 'string',
        role: 'json',
      },
      { id: 'mop-in-station', name: 'Mop In Station (4-52)', siid: 4, piid: 52, type: 'number', role: 'value' },
      { id: 'mop-pad-installed', name: 'Mop Pad Installed (4-53)', siid: 4, piid: 53, type: 'number', role: 'value' },
      { id: 'task-type', name: 'Task Type (4-58)', siid: 4, piid: 58, type: 'number', role: 'value' },
      { id: 'drainage-status', name: 'Drainage Status (4-60)', siid: 4, piid: 60, type: 'number', role: 'value' },
      {
        id: 'cleaning-progress',
        name: 'Cleaning Progress (4-63)',
        siid: 4,
        piid: 63,
        type: 'number',
        role: 'value',
        unit: '%',
      },
      {
        id: 'drying-progress',
        name: 'Drying Progress (4-64)',
        siid: 4,
        piid: 64,
        type: 'number',
        role: 'value',
        unit: '%',
      },
      { id: 'device-capability', name: 'Device Capability (4-83)', siid: 4, piid: 83, type: 'number', role: 'value' },
      // SIID 5 - DND
      { id: 'dnd-task', name: 'DND Task Config (5-4)', siid: 5, piid: 4, type: 'string', role: 'json' },
      // SIID 6 - Map
      { id: 'multi-floor-map', name: 'Multi Floor Map (6-7)', siid: 6, piid: 7, type: 'number', role: 'value' },
      { id: 'map-list', name: 'Map List (6-8)', siid: 6, piid: 8, type: 'string', role: 'json' },
      { id: 'recovery-map-list', name: 'Recovery Map List (6-9)', siid: 6, piid: 9, type: 'string', role: 'json' },
      {
        id: 'map-recovery-status',
        name: 'Map Recovery Status (6-11)',
        siid: 6,
        piid: 11,
        type: 'number',
        role: 'value',
      },
      { id: 'map-backup-status', name: 'Map Backup Status (6-14)', siid: 6, piid: 14, type: 'number', role: 'value' },
      { id: 'wifi-map', name: 'WiFi Map (6-15)', siid: 6, piid: 15, type: 'string', role: 'text' },
      // SIID 7 - Audio (read-only)
      { id: 'voice-packet-id', name: 'Voice Pack (7-2)', siid: 7, piid: 2, type: 'string', role: 'text' },
      { id: 'voice-assistant', name: 'Voice Assistant (7-5)', siid: 7, piid: 5, type: 'number', role: 'value' },
      {
        id: 'voice-assistant-language',
        name: 'Voice Language (7-10)',
        siid: 7,
        piid: 10,
        type: 'string',
        role: 'text',
      },
      // SIID 8 - Schedule
      { id: 'timezone', name: 'Timezone (8-1)', siid: 8, piid: 1, type: 'string', role: 'text' },
      { id: 'schedule', name: 'Schedule (8-2)', siid: 8, piid: 2, type: 'string', role: 'json' },
      { id: 'cruise-schedule', name: 'Cruise Schedule (8-5)', siid: 8, piid: 5, type: 'string', role: 'text' },
      // SIID 9 - Main Brush
      {
        id: 'main-brush-time-left',
        name: 'Main Brush Time Left (9-1)',
        siid: 9,
        piid: 1,
        type: 'number',
        role: 'value',
        unit: 'h',
      },
      {
        id: 'main-brush-left',
        name: 'Main Brush Life Left (9-2)',
        siid: 9,
        piid: 2,
        type: 'number',
        role: 'value',
        unit: '%',
      },
      // SIID 10 - Side Brush
      {
        id: 'side-brush-time-left',
        name: 'Side Brush Time Left (10-1)',
        siid: 10,
        piid: 1,
        type: 'number',
        role: 'value',
        unit: 'h',
      },
      {
        id: 'side-brush-left',
        name: 'Side Brush Life Left (10-2)',
        siid: 10,
        piid: 2,
        type: 'number',
        role: 'value',
        unit: '%',
      },
      // SIID 11 - Filter
      {
        id: 'filter-left',
        name: 'Filter Life Left (11-1)',
        siid: 11,
        piid: 1,
        type: 'number',
        role: 'value',
        unit: '%',
      },
      {
        id: 'filter-time-left',
        name: 'Filter Time Left (11-2)',
        siid: 11,
        piid: 2,
        type: 'number',
        role: 'value',
        unit: 'h',
      },
      // SIID 12 - Statistics
      {
        id: 'first-cleaning-date',
        name: 'First Cleaning Date (12-1)',
        siid: 12,
        piid: 1,
        type: 'number',
        role: 'date',
      },
      {
        id: 'total-cleaning-time',
        name: 'Total Cleaning Time (12-2)',
        siid: 12,
        piid: 2,
        type: 'number',
        role: 'value',
        unit: 'min',
      },
      { id: 'cleaning-count', name: 'Cleaning Count (12-3)', siid: 12, piid: 3, type: 'number', role: 'value' },
      {
        id: 'total-cleaned-area',
        name: 'Total Cleaned Area (12-4)',
        siid: 12,
        piid: 4,
        type: 'number',
        role: 'value',
        unit: 'm²',
      },
      {
        id: 'total-runtime',
        name: 'Total Runtime (12-5)',
        siid: 12,
        piid: 5,
        type: 'number',
        role: 'value',
        unit: 'min',
      },
      {
        id: 'total-cruise-time',
        name: 'Total Cruise Time (12-6)',
        siid: 12,
        piid: 6,
        type: 'number',
        role: 'value',
        unit: 'min',
      },
      // SIID 15 - Auto Empty
      {
        id: 'dust-collection',
        name: 'Dust Collection Available (15-3)',
        siid: 15,
        piid: 3,
        type: 'number',
        role: 'value',
      },
      { id: 'auto-empty-status', name: 'Auto Empty Status (15-5)', siid: 15, piid: 5, type: 'number', role: 'value' },
      // SIID 16 - Sensor
      {
        id: 'sensor-dirty-left',
        name: 'Sensor Life Left (16-1)',
        siid: 16,
        piid: 1,
        type: 'number',
        role: 'value',
        unit: '%',
      },
      {
        id: 'sensor-dirty-time-left',
        name: 'Sensor Time Left (16-2)',
        siid: 16,
        piid: 2,
        type: 'number',
        role: 'value',
        unit: 'h',
      },
      // SIID 27 - Station Status
      {
        id: 'clean-water-tank-status',
        name: 'Clean Water Tank (27-1)',
        siid: 27,
        piid: 1,
        type: 'number',
        role: 'value',
        states: { 0: 'Installed', 1: 'Not installed', 2: 'Low water', 3: 'Not installed' },
      },
      {
        id: 'dirty-water-tank-status',
        name: 'Dirty Water Tank (27-2)',
        siid: 27,
        piid: 2,
        type: 'number',
        role: 'value',
        states: { 0: 'Installed', 1: 'Not installed or full' },
      },
      {
        id: 'dust-bag-status',
        name: 'Dust Bag (27-3)',
        siid: 27,
        piid: 3,
        type: 'number',
        role: 'value',
        states: { 0: 'Installed', 1: 'Not installed', 2: 'Check' },
      },
      { id: 'detergent-status', name: 'Detergent Status (27-4)', siid: 27, piid: 4, type: 'number', role: 'value' },
      {
        id: 'station-drainage-status',
        name: 'Station Drainage (27-5)',
        siid: 27,
        piid: 5,
        type: 'number',
        role: 'value',
      },
      { id: 'hot-water-status', name: 'Hot Water Status (27-15)', siid: 27, piid: 15, type: 'number', role: 'value' },
      // SIID 28 - Extended Settings (read-only)
      { id: 'lds-state', name: 'LDS State (28-4)', siid: 28, piid: 4, type: 'number', role: 'value' },
      {
        id: 'dnd-disable-resume',
        name: 'DND Disable Resume (28-14)',
        siid: 28,
        piid: 14,
        type: 'number',
        role: 'value',
      },
      {
        id: 'dnd-disable-auto-empty',
        name: 'DND Disable Auto Empty (28-15)',
        siid: 28,
        piid: 15,
        type: 'number',
        role: 'value',
      },
      { id: 'dnd-reduce-volume', name: 'DND Reduce Volume (28-16)', siid: 28, piid: 16, type: 'number', role: 'value' },
      {
        id: 'dynamic-obstacle-cleaning',
        name: 'Dynamic Obstacle Cleaning (28-18)',
        siid: 28,
        piid: 18,
        type: 'number',
        role: 'value',
      },
      { id: 'smart-mop-washing', name: 'Smart Mop Washing (28-22)', siid: 28, piid: 22, type: 'number', role: 'value' },
      {
        id: 'side-brush-carpet-rotate',
        name: 'Side Brush Carpet Rotate (28-29)',
        siid: 28,
        piid: 29,
        type: 'number',
        role: 'value',
      },
      // SIID 30 - Wheel
      {
        id: 'wheel-dirty-time-left',
        name: 'Wheel Time Left (30-1)',
        siid: 30,
        piid: 1,
        type: 'number',
        role: 'value',
        unit: 'h',
      },
      {
        id: 'wheel-dirty-left',
        name: 'Wheel Life Left (30-2)',
        siid: 30,
        piid: 2,
        type: 'number',
        role: 'value',
        unit: '%',
      },
      // SIID 10001 - Camera
      {
        id: 'camera-light-brightness',
        name: 'Camera Light Brightness (10001-9)',
        siid: 10001,
        piid: 9,
        type: 'string',
        role: 'text',
      },
      // AutoSwitch parsed values (no siid/piid, populated via parseVacuumAutoSwitch)
      { id: 'auto-drying', name: 'Auto Drying (AutoDry)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      {
        id: 'collision-avoidance',
        name: 'Collision Avoidance (LessColl)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      { id: 'fill-light', name: 'Fill Light (FillinLight)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      {
        id: 'stain-avoidance',
        name: 'Stain Avoidance (StainIdentify)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      {
        id: 'mopping-type',
        name: 'Mopping Type (CleanType)',
        type: 'number',
        role: 'value',
        desc: '0=Daily, 1=Accurate, 2=Deep',
        stateKeys: { 0: 'vacuum.mopping-type.daily', 1: 'vacuum.mopping-type.accurate', 2: 'vacuum.mopping-type.deep' },
      },
      {
        id: 'clean-genius',
        name: 'CleanGenius (SmartHost)',
        type: 'number',
        role: 'value',
        desc: '0=Off, 1=Routine, 2=Deep',
        stateKeys: { 0: 'vacuum.cleangenius-mode.off', 1: 'vacuum.cleangenius-mode.routine', 2: 'vacuum.cleangenius-mode.deep' },
      },
      {
        id: 'cleaning-route',
        name: 'Cleaning Route (CleanRoute)',
        type: 'number',
        role: 'value',
        desc: '1=Standard, 2=Intensive, 3=Deep, 4=Quick',
        stateKeys: { 1: 'vacuum.cleaning-route.standard', 2: 'vacuum.cleaning-route.intensive', 3: 'vacuum.cleaning-route.deep', 4: 'vacuum.cleaning-route.quick' },
      },
      {
        id: 'wider-corner',
        name: 'Wider Corner Coverage (MeticulousTwist)',
        type: 'number',
        role: 'value',
        desc: '0=Off, 1=HighFreq, -7=LowFreq',
        stateKeys: { 0: 'vacuum.wider-corner.off', 1: 'vacuum.wider-corner.high-freq', '-7': 'vacuum.wider-corner.low-freq' },
      },
      {
        id: 'floor-direction',
        name: 'Floor Direction Cleaning (MaterialDirectionClean)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      {
        id: 'pet-focused',
        name: 'Pet Focused Cleaning (PetPartClean)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      {
        id: 'auto-recleaning',
        name: 'Auto Re-Cleaning (SmartAutoMop)',
        type: 'number',
        role: 'value',
        desc: '-1=disabled, 0=off, 1=on',
        stateKeys: { '-1': 'vacuum.auto-recleaning.disabled', 0: 'vacuum.auto-recleaning.off', 1: 'vacuum.auto-recleaning.on' },
      },
      {
        id: 'auto-rewashing',
        name: 'Auto Re-Washing (SmartAutoWash)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      { id: 'max-suction', name: 'Max Suction Power (SuctionMax)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      { id: 'smart-drying', name: 'Smart Drying (SmartDrying)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      { id: 'hot-washing', name: 'Hot Washing (HotWash)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      {
        id: 'uv-sterilization',
        name: 'UV Sterilization (UVLight)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      {
        id: 'custom-mopping-mode',
        name: 'Custom Mopping Mode (MopEffectSwitch)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      {
        id: 'self-clean-frequency',
        name: 'Self-Clean Frequency (BackWashType)',
        type: 'number',
        role: 'value',
        desc: '0=Per room, 1=Standard, 2=High',
        stateKeys: { 0: 'vacuum.self-clean-frequency.per-room', 1: 'vacuum.self-clean-frequency.standard', 2: 'vacuum.self-clean-frequency.high' },
      },
      {
        id: 'intensive-carpet',
        name: 'Intensive Carpet Cleaning (CarpetFineClean)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      {
        id: 'gap-cleaning-extension',
        name: 'Gap Cleaning Extension (LacuneMopScalable)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      {
        id: 'mopping-under-furniture',
        name: 'Mopping Under Furniture (MopScalable2)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      {
        id: 'ultra-clean-mode',
        name: 'Ultra Clean Mode (SuperWash)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
      { id: 'mop-extend', name: 'Mop Extend (MopExtrSwitch)', type: 'number', role: 'value', desc: '0=off, 1=on' },
      {
        id: 'mop-extend-frequency',
        name: 'Mop Extend Frequency (ExtrFreq)',
        type: 'number',
        role: 'value',
        desc: '1=Low, 2=High',
        stateKeys: { 1: 'vacuum.mop-extend-frequency.low', 2: 'vacuum.mop-extend-frequency.high' },
      },
      {
        id: 'smart-charging',
        name: 'Smart Charging (SmartCharge)',
        type: 'number',
        role: 'value',
        desc: '0=off, 1=on',
      },
    ];

    const remoteStates = [
      // SIID 4 - Vacuum settings
      {
        id: 'suction-level',
        name: 'Suction Level (4-4)',
        siid: 4,
        piid: 4,
        type: 'number',
        role: 'level',
        states: { 0: 'Quiet', 1: 'Standard', 2: 'Strong', 3: 'Turbo' },
      },
      {
        id: 'water-volume',
        name: 'Water Volume (4-5)',
        siid: 4,
        piid: 5,
        type: 'number',
        role: 'level',
        states: { 1: 'Low', 2: 'Medium', 3: 'High' },
      },
      {
        id: 'cleaning-mode',
        name: 'Cleaning Mode (4-23)',
        siid: 4,
        piid: 23,
        type: 'number',
        role: 'level',
        states: { 0: 'Sweeping', 1: 'Mopping', 2: 'Sweep+Mop', 3: 'Mop after sweep' },
      },
      { id: 'resume-cleaning', name: 'Resume Cleaning (4-11)', siid: 4, piid: 11, type: 'boolean', role: 'switch' },
      { id: 'carpet-boost', name: 'Carpet Boost (4-12)', siid: 4, piid: 12, type: 'boolean', role: 'switch' },
      {
        id: 'obstacle-avoidance',
        name: 'Obstacle Avoidance (4-21)',
        siid: 4,
        piid: 21,
        type: 'boolean',
        role: 'switch',
      },
      {
        id: 'ai-detection',
        name: 'AI Detection (4-22)',
        siid: 4,
        piid: 22,
        type: 'number',
        role: 'level',
        write: false,
      },
      {
        id: 'customized-cleaning',
        name: 'Customized Cleaning (4-26)',
        siid: 4,
        piid: 26,
        type: 'boolean',
        role: 'switch',
      },
      { id: 'child-lock', name: 'Child Lock (4-27)', siid: 4, piid: 27, type: 'boolean', role: 'switch' },
      {
        id: 'carpet-sensitivity',
        name: 'Carpet Sensitivity (4-28)',
        siid: 4,
        piid: 28,
        type: 'number',
        role: 'level',
        states: { 1: 'Low', 2: 'Medium', 3: 'High' },
      },
      { id: 'tight-mopping', name: 'Tight Mopping (4-29)', siid: 4, piid: 29, type: 'boolean', role: 'switch' },
      {
        id: 'carpet-recognition',
        name: 'Carpet Recognition (4-33)',
        siid: 4,
        piid: 33,
        type: 'boolean',
        role: 'switch',
      },
      { id: 'self-clean', name: 'Self Clean (4-34)', siid: 4, piid: 34, type: 'boolean', role: 'switch' },
      {
        id: 'carpet-cleaning',
        name: 'Carpet Cleaning Mode (4-36)',
        siid: 4,
        piid: 36,
        type: 'number',
        role: 'level',
        states: { 0: 'Avoid', 1: 'Adapt', 2: 'Ignore' },
      },
      {
        id: 'auto-add-detergent',
        name: 'Auto Add Detergent (4-37)',
        siid: 4,
        piid: 37,
        type: 'boolean',
        role: 'switch',
      },
      {
        id: 'drying-time',
        name: 'Drying Time (4-40)',
        siid: 4,
        piid: 40,
        type: 'number',
        role: 'level',
        states: { 2: '2h', 3: '3h', 4: '4h' },
      },
      { id: 'auto-mount-mop', name: 'Auto Mount Mop (4-45)', siid: 4, piid: 45, type: 'boolean', role: 'switch' },
      { id: 'mop-wash-level', name: 'Mop Wash Level (4-46)', siid: 4, piid: 46, type: 'number', role: 'level' },
      {
        id: 'auto-water-refilling',
        name: 'Auto Water Refilling (4-51)',
        siid: 4,
        piid: 51,
        type: 'boolean',
        role: 'switch',
      },
      // SIID 5 - DND
      { id: 'dnd-enable', name: 'Do Not Disturb (5-1)', siid: 5, piid: 1, type: 'boolean', role: 'switch' },
      { id: 'dnd-start', name: 'DND Start Time (5-2)', siid: 5, piid: 2, type: 'string', role: 'text' },
      { id: 'dnd-end', name: 'DND End Time (5-3)', siid: 5, piid: 3, type: 'string', role: 'text' },
      // SIID 7 - Volume
      { id: 'volume', name: 'Volume (7-1)', siid: 7, piid: 1, type: 'number', role: 'level.volume' },
      // SIID 15 - Auto Empty
      {
        id: 'auto-dust-collecting',
        name: 'Auto Dust Collecting (15-1)',
        siid: 15,
        piid: 1,
        type: 'number',
        role: 'level',
      },
      {
        id: 'auto-empty-frequency',
        name: 'Auto Empty Frequency (15-2)',
        siid: 15,
        piid: 2,
        type: 'number',
        role: 'level',
      },
      // SIID 28 - Extended Settings (writable)
      { id: 'wetness-level', name: 'Wetness Level (28-1)', siid: 28, piid: 1, type: 'number', role: 'level' },
      {
        id: 'clean-carpets-first',
        name: 'Clean Carpets First (28-2)',
        siid: 28,
        piid: 2,
        type: 'number',
        role: 'level',
      },
      { id: 'auto-lds-coverage', name: 'Auto LDS Coverage (28-3)', siid: 28, piid: 3, type: 'number', role: 'level' },
      {
        id: 'cleangenius-mode',
        name: 'CleanGenius Mode (28-5)',
        siid: 28,
        piid: 5,
        type: 'number',
        role: 'level',
        states: { 0: 'Off', 1: 'Routine', 2: 'Deep' },
      },
      {
        id: 'water-temperature',
        name: 'Water Temperature (28-8)',
        siid: 28,
        piid: 8,
        type: 'number',
        role: 'level',
        states: { 0: 'Cold', 1: 'Warm', 2: 'Hot', 3: 'Boiling' },
      },
      { id: 'silent-drying', name: 'Silent Drying (28-27)', siid: 28, piid: 27, type: 'number', role: 'level' },
      { id: 'hair-compression', name: 'Hair Compression (28-28)', siid: 28, piid: 28, type: 'number', role: 'level' },
      {
        id: 'mopping-with-detergent',
        name: 'Mopping With Detergent (28-52)',
        siid: 28,
        piid: 52,
        type: 'number',
        role: 'level',
      },
    ];

    // AutoSwitch SET commands (set_properties siid:4 piid:50)
    const autoSwitchRemotes = [
      {
        id: 'set-auto-drying',
        name: 'Set Auto Drying',
        autoSwitchKey: 'AutoDry',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-collision-avoidance',
        name: 'Set Collision Avoidance',
        autoSwitchKey: 'LessColl',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-fill-light',
        name: 'Set Fill Light',
        autoSwitchKey: 'FillinLight',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-stain-avoidance',
        name: 'Set Stain Avoidance',
        autoSwitchKey: 'StainIdentify',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-mopping-type',
        name: 'Set Mopping Type',
        autoSwitchKey: 'CleanType',
        type: 'number',
        role: 'level',
        desc: '0=Daily, 1=Accurate, 2=Deep',
        stateKeys: { 0: 'vacuum.mopping-type.daily', 1: 'vacuum.mopping-type.accurate', 2: 'vacuum.mopping-type.deep' },
      },
      {
        id: 'set-clean-genius',
        name: 'Set CleanGenius',
        autoSwitchKey: 'SmartHost',
        type: 'number',
        role: 'level',
        desc: '0=Off, 1=Routine, 2=Deep',
        stateKeys: { 0: 'vacuum.cleangenius-mode.off', 1: 'vacuum.cleangenius-mode.routine', 2: 'vacuum.cleangenius-mode.deep' },
      },
      {
        id: 'set-cleaning-route',
        name: 'Set Cleaning Route',
        autoSwitchKey: 'CleanRoute',
        type: 'number',
        role: 'level',
        desc: '1=Standard, 2=Intensive, 3=Deep, 4=Quick',
        stateKeys: { 1: 'vacuum.cleaning-route.standard', 2: 'vacuum.cleaning-route.intensive', 3: 'vacuum.cleaning-route.deep', 4: 'vacuum.cleaning-route.quick' },
      },
      {
        id: 'set-wider-corner',
        name: 'Set Wider Corner Coverage',
        autoSwitchKey: 'MeticulousTwist',
        type: 'number',
        role: 'level',
        desc: '0=Off, 1=HighFreq, -7=LowFreq',
        stateKeys: { 0: 'vacuum.wider-corner.off', 1: 'vacuum.wider-corner.high-freq', '-7': 'vacuum.wider-corner.low-freq' },
      },
      {
        id: 'set-floor-direction',
        name: 'Set Floor Direction Cleaning',
        autoSwitchKey: 'MaterialDirectionClean',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-pet-focused',
        name: 'Set Pet Focused Cleaning',
        autoSwitchKey: 'PetPartClean',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-smart-charging',
        name: 'Set Smart Charging',
        autoSwitchKey: 'SmartCharge',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-hot-washing',
        name: 'Set Hot Washing',
        autoSwitchKey: 'HotWash',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-uv-sterilization',
        name: 'Set UV Sterilization',
        autoSwitchKey: 'UVLight',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-max-suction',
        name: 'Set Max Suction Power',
        autoSwitchKey: 'SuctionMax',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-ultra-clean',
        name: 'Set Ultra Clean Mode',
        autoSwitchKey: 'SuperWash',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-mop-extend',
        name: 'Set Mop Extend',
        autoSwitchKey: 'MopExtrSwitch',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-self-clean-frequency',
        name: 'Set Self-Clean Frequency',
        autoSwitchKey: 'BackWashType',
        type: 'number',
        role: 'level',
        desc: '0=Per room, 1=Standard, 2=High',
        stateKeys: { 0: 'vacuum.self-clean-frequency.per-room', 1: 'vacuum.self-clean-frequency.standard', 2: 'vacuum.self-clean-frequency.high' },
      },
      {
        id: 'set-intensive-carpet',
        name: 'Set Intensive Carpet Cleaning',
        autoSwitchKey: 'CarpetFineClean',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-gap-cleaning',
        name: 'Set Gap Cleaning Extension',
        autoSwitchKey: 'LacuneMopScalable',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-mopping-under-furniture',
        name: 'Set Mopping Under Furniture',
        autoSwitchKey: 'MopScalable2',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-smart-drying',
        name: 'Set Smart Drying',
        autoSwitchKey: 'SmartDrying',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
      {
        id: 'set-custom-mopping',
        name: 'Set Custom Mopping Mode',
        autoSwitchKey: 'MopEffectSwitch',
        type: 'boolean',
        role: 'switch',
        desc: '0=off, 1=on',
      },
    ];

    const actionStates = [
      { id: 'start-clean', name: 'Start Cleaning (2-1)', siid: 2, aiid: 1, in: [] },
      {
        id: 'startCleaning',
        name: 'Start Cleaning (trigger)',
        siid: 2,
        aiid: 1,
        in: [],
        desc: 'Widget/script trigger for a full-room clean. Same MIoT action as start-clean, ignores custom-room-cleaning selection.',
      },
      { id: 'pause', name: 'Pause Cleaning (2-2)', siid: 2, aiid: 2, in: [] },
      { id: 'return-to-dock', name: 'Return to Dock (3-1)', siid: 3, aiid: 1, in: [] },
      {
        id: 'start-custom-clean',
        name: 'Start Custom Clean (4-1)',
        siid: 4,
        aiid: 1,
        in: [{ piid: 1, value: 18 }],
        desc: 'Default: segment clean. Override "in" for zone/spot cleaning',
      },
      { id: 'stop', name: 'Stop Cleaning (4-2)', siid: 4, aiid: 2, in: [] },
      { id: 'clear-warning', name: 'Clear Warning (4-3)', siid: 4, aiid: 3, in: [] },
      { id: 'start-washing', name: 'Start Mop Washing (4-4)', siid: 4, aiid: 4, in: [] },
      // Trocknen hat KEINE eigene Aktion am Geraet: HA schickt dieselbe Aktion 4-4 und
      // unterscheidet ueber ein Code-Paar in piid 10 (device.py 5133-5146,
      // start_self_wash_base): "2,1" waschen, "3,1" trocknen an, "3,0" trocknen aus.
      // Ohne diese Objekte laesst sich das Code-Paar nicht senden — 4-4 ist als Button
      // (boolean) angelegt, und dann geht immer "in: []" raus, also Waschen.
      { id: 'start-drying', name: 'Start Mop Drying (4-4)', siid: 4, aiid: 4, in: [{ piid: 10, value: '3,1' }] },
      { id: 'stop-drying', name: 'Stop Mop Drying (4-4)', siid: 4, aiid: 4, in: [{ piid: 10, value: '3,0' }] },
      // Angehaltenen Waschgang fortsetzen. HA behandelt das getrennt vom Starten
      // (device.py 5156-5166): bei washing_paused geht "1,1" raus, sonst "2,1".
      // Ohne dieses Objekt bleibt ein pausierter Waschgang haengen — der Button
      // start-washing sendet "in: []" und das Geraet nimmt es nicht als Fortsetzen.
      { id: 'resume-washing', name: 'Resume Mop Washing (4-4)', siid: 4, aiid: 4, in: [{ piid: 10, value: '1,1' }] },
      // Laufenden Waschgang anhalten (HA pause_washing, device.py 5193-5216: "1,0").
      // NICHT dasselbe wie stop (4-2) — der beendet den ganzen Auftrag.
      { id: 'pause-washing', name: 'Pause Mop Washing (4-4)', siid: 4, aiid: 4, in: [{ piid: 10, value: '1,0' }] },
      { id: 'locate', name: 'Locate Robot (7-1)', siid: 7, aiid: 1, in: [] },
      { id: 'start-auto-empty', name: 'Start Auto Empty (15-1)', siid: 15, aiid: 1, in: [] },
      // Consumable resets
      { id: 'reset-main-brush', name: 'Reset Main Brush (9-1)', siid: 9, aiid: 1, in: [] },
      { id: 'reset-side-brush', name: 'Reset Side Brush (10-1)', siid: 10, aiid: 1, in: [] },
      { id: 'reset-filter', name: 'Reset Filter (11-1)', siid: 11, aiid: 1, in: [] },
      { id: 'reset-sensor', name: 'Reset Sensor (16-1)', siid: 16, aiid: 1, in: [] },
    ];

    await this.extendObject(did + '.status', { type: 'channel', common: { name: 'Vacuum Status' }, native: {} });
    await this.extendObject(did + '.remote', { type: 'channel', common: { name: 'Vacuum Remote' }, native: {} });

    for (const s of statusStates) {
      // Einträge aus lib/specs (SIID 2,3,4,5,6,7,8,9,10,11,12,15,16,27,28,30,10001) werden lazy erstellt — hier überspringen
      if (s.siid && s.piid && lookup.propsToId[`${s.siid}-${s.piid}`]) {
        continue;
      }
      const path = `${did}.status.${s.id}`;
      let sStates = /** @type {any} */ (s.states);
      if (!sStates && s.stateKeys) {
        sStates = {};
        for (const [k, stateKey] of Object.entries(s.stateKeys)) {
          sStates[k] = I18n.translate(stateKey);
        }
      }
      await this.extendObject(path, {
        type: 'state',
        common: /** @type {any} */ ({
          name: s.name,
          type: s.type,
          role: s.role,
          read: true,
          write: false,
          unit: s.unit || '',
          ...(sStates ? { states: sStates } : {}),
          ...(s.desc ? { desc: s.desc } : {}),
        }),
        native: { siid: s.siid, piid: s.piid, did: did },
      });
      if (s.siid && s.piid) {
        this.specPropsToIdDict[did][`${s.siid}-${s.piid}`] = path;
        this.specStatusDict[did].push({ did: did, siid: s.siid, code: 0, piid: s.piid, updateTime: 0 });
      }
    }

    for (const r of remoteStates) {
      // Einträge aus lib/specs (SIID 4,5,7,15,28) werden lazy erstellt — hier überspringen
      if (r.siid && r.piid && lookup.propsToId[`${r.siid}-${r.piid}`]) {
        continue;
      }
      const path = `${did}.remote.${r.id}`;
      await this.extendObject(path, {
        type: 'state',
        common: /** @type {any} */ ({
          name: r.name,
          type: r.type,
          role: r.role,
          read: true,
          write: true,
          ...(r.states ? { states: r.states } : {}),
        }),
        native: { siid: r.siid, piid: r.piid, did: did },
      });
      this.specPropsToIdDict[did][`${r.siid}-${r.piid}`] = path;
    }

    for (const c of autoSwitchRemotes) {
      const path = `${did}.remote.${c.id}`;
      let cStates;
      if (c.stateKeys) {
        cStates = {};
        for (const [k, stateKey] of Object.entries(c.stateKeys)) {
          cStates[k] = I18n.translate(stateKey);
        }
      }
      await this.extendObject(path, {
        type: 'state',
        common: /** @type {any} */ ({
          name: c.name,
          type: c.type,
          role: c.role,
          read: true,
          write: true,
          ...(cStates ? { states: cStates } : {}),
          ...(c.desc ? { desc: c.desc } : {}),
        }),
        native: { autoSwitchKey: c.autoSwitchKey, did: did },
      });
    }

    for (const a of actionStates) {
      const path = `${did}.remote.${a.id}`;
      const isButton = a.in.length === 0;
      await this.extendObject(path, {
        type: 'state',
        common: /** @type {any} */ (
          isButton
            ? { name: a.name, type: 'boolean', role: 'button', read: false, write: true }
            : { name: a.name, type: 'string', role: 'text', read: true, write: true, def: JSON.stringify(a.in), ...(a.desc ? { desc: a.desc } : {}) }
        ),
        native: { siid: a.siid, aiid: a.aiid, did: did },
      });
      this.specActionsToIdDict[did][`${a.siid}-${a.aiid}`] = path;
    }

    await this.extendObject(`${did}.remote.fetchMap`, {
      type: 'state',
      common: { name: 'Fetch Vacuum Map', type: 'boolean', role: 'button', read: false, write: true },
      native: {},
    });
    await this.extendObject(`${did}.remote.customCommand`, {
      type: 'state',
      common: { name: 'Send Custom Command', type: 'string', role: 'text', read: true, write: true },
      native: {},
    });

    // custom-room-cleaning: top-level channel + persistent control states
    await this.extendObject(`${did}.remote.custom-room-cleaning`, {
      type: 'channel',
      common: { name: 'Custom Room Cleaning' },
      native: {},
    });
    const _crcActiveMapPath = `${did}.remote.custom-room-cleaning.active-map`;
    await this.extendObject(_crcActiveMapPath, {
      type: 'state',
      common: { name: 'Active Map ID', type: 'string', role: 'text', read: true, write: true },
      native: {},
    });
    const _crcCmdPath = `${did}.remote.custom-room-cleaning.customCommand`;
    await this.extendObject(_crcCmdPath, {
      type: 'state',
      common: { name: 'Custom Command (selects JSON)', type: 'string', role: 'text', read: true, write: true },
      native: {},
    });
    const _crcExistingCmd = await this.getStateAsync(_crcCmdPath);
    if (!_crcExistingCmd || _crcExistingCmd.val === null || _crcExistingCmd.val === undefined) {
      await this.setState(_crcCmdPath, '{"selects":[]}', true);
    }
    const _crcRepeatsPath = `${did}.remote.custom-room-cleaning.repeats`;
    await this.extendObject(_crcRepeatsPath, {
      type: 'state',
      common: {
        name: 'Cleaning Repeats',
        type: 'number',
        role: 'level',
        min: 1,
        max: 3,
        def: 1,
        states: { 1: '1x', 2: '2x', 3: '3x' },
        read: true,
        write: true,
      },
      native: {},
    });
    const _crcExistingRepeats = await this.getStateAsync(_crcRepeatsPath);
    if (!_crcExistingRepeats || _crcExistingRepeats.val === null || _crcExistingRepeats.val === undefined) {
      await this.setState(_crcRepeatsPath, 1, true);
    }
    await this.extendObject(`${did}.remote.custom-room-cleaning.start`, {
      type: 'state',
      common: { name: 'Start Custom Room Cleaning', type: 'boolean', role: 'button', read: false, write: true },
      native: {},
    });

    // cleaning-sequence (F10a): channel + control states for the cleanOrder feature
    // (siid 6 / aiid 2 / piid 4). `order` holds the room IDs in cleaning order, `apply`
    // triggers the stateChange handler, `active` reflects whether a sequence is in effect.
    // See F10A_LIVE_TEST_ANALYSE.md Teil F, CLEANING_SEQUENCE_ANALYSE.md.
    await this.extendObject(`${did}.remote.cleaning-sequence`, {
      type: 'channel',
      common: { name: 'Cleaning Sequence' },
      native: {},
    });
    const _cseqOrderPath = `${did}.remote.cleaning-sequence.order`;
    await this.extendObject(_cseqOrderPath, {
      type: 'state',
      common: {
        name: 'Cleaning Sequence Order (Room IDs in cleaning order)',
        type: 'string',
        role: 'json',
        read: true,
        write: true,
        def: '[]',
      },
      native: {},
    });
    const _cseqExistingOrder = await this.getStateAsync(_cseqOrderPath);
    if (!_cseqExistingOrder || _cseqExistingOrder.val === null || _cseqExistingOrder.val === undefined) {
      await this.setState(_cseqOrderPath, '[]', true);
    }
    await this.extendObject(`${did}.remote.cleaning-sequence.apply`, {
      type: 'state',
      common: {
        name: 'Apply Cleaning Sequence to Device',
        type: 'boolean',
        role: 'button',
        read: false,
        write: true,
      },
      native: {},
    });
    const _cseqActivePath = `${did}.remote.cleaning-sequence.active`;
    await this.extendObject(_cseqActivePath, {
      type: 'state',
      common: {
        name: 'Cleaning Sequence Currently Active',
        type: 'boolean',
        role: 'indicator',
        read: true,
        write: false,
        def: false,
      },
      native: {},
    });
    const _cseqExistingActive = await this.getStateAsync(_cseqActivePath);
    if (!_cseqExistingActive || _cseqExistingActive.val === null || _cseqExistingActive.val === undefined) {
      await this.setState(_cseqActivePath, false, true);
    }

    // Tank-Verbrauchsmanagement (D1a): Konfigurierbare Tank-Kapazitaet + Verbrauch pro
    // Wasch-Session, daraus berechneter Restwasser-Stand. Siehe TANK_ANALYSE.md.
    await this.extendObject(`${did}.config.tank`, {
      type: 'channel',
      common: { name: 'Water Tank Management' },
      native: {},
    });
    const _tankConfigStates = [
      { id: 'capacity-ml', name: 'Tank Capacity', unit: 'ml', def: 4000 },
      { id: 'ml-per-wash', name: 'Water Usage per Wash Session', unit: 'ml', def: 200 },
      { id: 'warn-threshold-pct', name: 'Warn Threshold', unit: '%', def: 30 },
      { id: 'critical-threshold-pct', name: 'Critical Threshold', unit: '%', def: 15 },
      { id: 'wash-counter', name: 'Wash Session Counter', unit: null, def: 0 },
    ];
    for (const s of _tankConfigStates) {
      const _tankStatePath = `${did}.config.tank.${s.id}`;
      const _tankCommon = /** @type {any} */ ({
        name: s.name,
        type: 'number',
        role: 'value',
        read: true,
        write: true,
        def: s.def,
      });
      if (s.unit) {
        _tankCommon.unit = s.unit;
      }
      await this.extendObject(_tankStatePath, { type: 'state', common: _tankCommon, native: {} });
      // Nutzer-Werte nach Adapter-Update nicht ueberschreiben - nur bei fehlendem Wert Default setzen.
      const _existingTankState = await this.getStateAsync(_tankStatePath);
      if (!_existingTankState || _existingTankState.val === null || _existingTankState.val === undefined) {
        await this.setState(_tankStatePath, s.def, true);
      }
    }
    const _tankResultStates = [
      { id: 'remaining-ml', name: 'Remaining Water', type: 'number', role: 'value', unit: 'ml' },
      { id: 'remaining-washes', name: 'Remaining Wash Sessions', type: 'number', role: 'value', unit: null },
      { id: 'status', name: 'Tank Status', type: 'string', role: 'text', unit: null },
    ];
    for (const s of _tankResultStates) {
      const _tankCommon = /** @type {any} */ ({
        name: s.name,
        type: s.type,
        role: s.role,
        read: true,
        write: false,
      });
      if (s.unit) {
        _tankCommon.unit = s.unit;
      }
      await this.extendObject(`${did}.config.tank.${s.id}`, { type: 'state', common: _tankCommon, native: {} });
    }
    await this._recalcTank(did);

    // Widget-UI-Einstellungen: rein UI-seitig, Adapter greift inhaltlich nicht ein.
    // Persistenz-Basis fuer das kommende Config-Overlay (E2) - Struktur (sichtbarePanels,
    // seitenleisteBreite, hintergrund, zahnradSichtbar, spaeter panelEinstellungen) wird
    // ausschliesslich vom Widget definiert; der Adapter legt den State nur an und ruehrt
    // den Inhalt sonst nicht an (kein Schema, kein onStateChange-Handler). Liegt unter
    // config.* statt info.* (kein eigener Channel noetig, analog zu config.tank.<id>,
    // die auch ohne separaten Channel direkt als States existieren).
    const _widgetConfigPath = `${did}.config.widget`;
    await this.extendObject(_widgetConfigPath, {
      type: 'state',
      common: {
        name: 'Widget UI Configuration (JSON)',
        type: 'string',
        role: 'json',
        read: true,
        write: true,
        def: '{}',
      },
      native: {},
    });

    // Einmalige Migration vom fruehreren Speicherort <did>.info.widgetConfig (E0) nach
    // <did>.config.widget. Grundsatz: config.widget ist die Wahrheit, SOBALD es eigenen
    // Inhalt hat - info.widgetConfig wird nur uebernommen, wenn config.widget noch KEINEN
    // eigenen Inhalt hat (fehlt, ist noch der leere Default "{}", oder enthaelt kein
    // gueltiges JSON). Ohne diese Bedingung wuerde ein zufaellig wieder aufgetauchter alter
    // State (z.B. Backup-Restore, manuell angelegt) bei jedem Adapter-Neustart den
    // aktuelleren config.widget-Inhalt ueberschreiben. Reihenfolge beim tatsaechlichen
    // Migrieren bewusst: Wert ZUERST in den neuen State kopieren, ERST DANACH den alten
    // State loeschen - geht beim Kopieren etwas schief, bleibt der alte Wert als
    // Ruecksicherung liegen statt verloren zu gehen. Nur der State wird geloescht (nicht
    // der info-Channel selbst). In jedem Fall, der NICHT migriert (config.widget hat schon
    // Inhalt), wird ein noch vorhandener alter State trotzdem aufgeraeumt (geloescht), nur
    // eben ohne config.widget anzufassen.
    const _hatGueltigenJsonInhalt = val => {
      if (val === null || val === undefined) return false;
      try {
        const _parsed = JSON.parse(val);
        return _parsed !== null && typeof _parsed === 'object';
      } catch (e) {
        return false;
      }
    };
    const _existingWidgetConfig = await this.getStateAsync(_widgetConfigPath);
    const _widgetConfigHatInhalt =
      !!_existingWidgetConfig &&
      _existingWidgetConfig.val !== '{}' &&
      _hatGueltigenJsonInhalt(_existingWidgetConfig.val);

    const _oldWidgetConfigPath = `${did}.info.widgetConfig`;
    const _oldWidgetConfigState = await this.getStateAsync(_oldWidgetConfigPath);
    const _oldHatGueltigenInhalt = !!_oldWidgetConfigState && _hatGueltigenJsonInhalt(_oldWidgetConfigState.val);

    if (!_widgetConfigHatInhalt && _oldHatGueltigenInhalt) {
      await this.setState(_widgetConfigPath, _oldWidgetConfigState.val, true);
      await this.delObject(_oldWidgetConfigPath);
      this.log.info(`Widget-Config fuer ${did} migriert von info.widgetConfig nach config.widget`);
    } else {
      if (_oldWidgetConfigState) {
        await this.delObject(_oldWidgetConfigPath);
      }
      if (!_widgetConfigHatInhalt) {
        await this.setState(_widgetConfigPath, '{}', true);
      }
    }

    // go-to-point: send the robot to a map coordinate without cleaning (cruise mode).
    // Coordinates use the same system as map.robot / map.charger.
    await this.extendObject(`${did}.remote.go-to-point`, {
      type: 'channel',
      common: { name: 'Go To Point' },
      native: {},
    });
    await this.extendObject(`${did}.remote.go-to-point.x`, {
      type: 'state',
      common: { name: 'Target X', type: 'number', role: 'value', read: true, write: true },
      native: {},
    });
    await this.extendObject(`${did}.remote.go-to-point.y`, {
      type: 'state',
      common: { name: 'Target Y', type: 'number', role: 'value', read: true, write: true },
      native: {},
    });
    await this.extendObject(`${did}.remote.go-to-point.use-current-position`, {
      type: 'state',
      common: {
        name: 'Copy Current Robot Position Into X/Y',
        type: 'boolean',
        role: 'button',
        read: false,
        write: true,
      },
      native: {},
    });
    await this.extendObject(`${did}.remote.go-to-point.start`, {
      type: 'state',
      common: { name: 'Go To Point', type: 'boolean', role: 'button', read: false, write: true },
      native: {},
    });

    const family = getModelFamily(device);
    // all-vacuum overrides apply to every vacuum, so call unconditionally;
    // applyModelOverrides() handles family === null internally.
    applyModelOverrides(family, did, {
      props:  this.specPropsToIdDict[did],
      meta:   this.specMetaDict[did],
      status: this.specStatusDict,
    }, {
      translate: (k) => I18n.translate(k),
      log: this.log,
    });
    await this._cleanupDeadMopInStation(did);
    await this._syncRemapObjectMetadata(did);

    this.log.info(
      `Vacuum states created: ${statusStates.length} status, ${remoteStates.length} remote, ${autoSwitchRemotes.length} autoSwitch, ${actionStates.length} actions`,
    );
  }

  // Berechnet remaining-ml, remaining-washes und status aus capacity-ml, ml-per-wash,
  // wash-counter und den beiden Schwellenwerten. Einzige Stelle, die diese drei RO-States
  // schreibt - wird nach jeder Aenderung eines der Eingabe-Werte erneut aufgerufen.
  async _recalcTank(did) {
    const _base = `${did}.config.tank`;
    const [_capacityState, _mlPerWashState, _counterState, _warnState, _criticalState] = await Promise.all([
      this.getStateAsync(`${_base}.capacity-ml`),
      this.getStateAsync(`${_base}.ml-per-wash`),
      this.getStateAsync(`${_base}.wash-counter`),
      this.getStateAsync(`${_base}.warn-threshold-pct`),
      this.getStateAsync(`${_base}.critical-threshold-pct`),
    ]);

    const _capacity = Number(_capacityState && _capacityState.val);
    const _mlPerWash = Number(_mlPerWashState && _mlPerWashState.val);
    const _counter = Number(_counterState && _counterState.val) || 0;
    const _warnPct = Number(_warnState && _warnState.val);
    const _criticalPct = Number(_criticalState && _criticalState.val);

    if (!_capacity || !_mlPerWash) {
      this.log.warn(`_recalcTank: capacity-ml oder ml-per-wash fehlt/ist 0 fuer ${did}, ueberspringe Berechnung`);
      return;
    }

    const _remainingMl = Math.max(0, _capacity - _counter * _mlPerWash);
    const _remainingWashes = Math.floor(_remainingMl / _mlPerWash);
    const _remainingPct = (_remainingMl / _capacity) * 100;

    let _status = 'ok';
    if (!Number.isNaN(_criticalPct) && _remainingPct <= _criticalPct) {
      _status = 'critical';
    } else if (!Number.isNaN(_warnPct) && _remainingPct <= _warnPct) {
      _status = 'warn';
    }

    await this.setState(`${_base}.remaining-ml`, _remainingMl, true);
    await this.setState(`${_base}.remaining-washes`, _remainingWashes, true);
    await this.setState(`${_base}.status`, _status, true);
  }

  async _setCustomRoomCleaningMap(device, mapId, areaInfo, displayName) {
    const did = device.did;
    const segTypeMap = buildSegmentTypeMap();
    const mapChannelPath = `${did}.remote.custom-room-cleaning.map-${mapId}`;

    await this.extendObject(mapChannelPath, {
      type: 'channel',
      common: { name: displayName || 'Map ' + mapId },
      native: {},
    });

    for (const roomId of Object.keys(areaInfo)) {
      const areaEntry = areaInfo[roomId];

      // Stable English slug from segment type; falls back to room-<id> for custom names (type=0)
      const aType = areaEntry && areaEntry.areaType;
      let roomSlug;
      if (aType && aType.type >= 1) {
        const typeSlug = segTypeMap[aType.type];
        const idxSuffix = aType.index > 0 ? `-${aType.index + 1}` : '';
        roomSlug = typeSlug ? `${typeSlug}${idxSuffix}` : `room-${roomId}`;
      } else {
        roomSlug = `room-${roomId}`;
      }

      // Display name — same three-condition logic as setMapInfos
      const _roomResult = getRoomDisplayName(roomId, areaEntry);
      let _roomName;
      if (_roomResult.type === 'custom') {
        _roomName = _roomResult.value;
      } else if (_roomResult.type === 'predefined') {
        const _translated = I18n.getTranslatedObject(_roomResult.nameKey);
        if (_roomResult.indexSuffix > 0) {
          _roomName = Object.fromEntries(
            Object.entries(_translated).map(([lang, val]) => [lang, `${val} ${_roomResult.indexSuffix}`]),
          );
        } else {
          _roomName = _translated;
        }
      } else {
        _roomName = _roomResult.value;
      }

      const roomPath = `${mapChannelPath}.${roomSlug}`;
      await this.extendObject(roomPath, {
        type: 'state',
        common: { name: _roomName, type: 'boolean', role: 'switch', read: true, write: true },
        native: { roomId: Number(roomId) },
      });
      const _existingRoom = await this.getStateAsync(roomPath);
      if (!_existingRoom || _existingRoom.val === null || _existingRoom.val === undefined) {
        await this.setState(roomPath, false, true);
      }
    }
  }

  // Keeps remote.custom-room-cleaning.map-<mapId> in sync with map.maps.<id>.mapName.
  // Only common.name of the map channel itself is touched - room states underneath are untouched.
  async _syncCustomRoomCleaningMapName(did, mapId, mapName) {
    if (mapId === undefined || mapId === null || mapId === '' || Number.isNaN(Number(mapId))) {
      // "current" is an alias for the active map and has no stable numeric id to sync against.
      return;
    }
    const mapChannelPath = `${did}.remote.custom-room-cleaning.map-${mapId}`;
    const existingObj = await this.getObjectAsync(mapChannelPath);
    if (existingObj) {
      if (existingObj.common?.name !== mapName) {
        await this.extendObject(mapChannelPath, { common: { name: mapName } });
      }
    } else {
      const areaInfo = this._areaInfoByMapId?.[did]?.[String(mapId)];
      if (areaInfo) {
        const device = this.deviceArray.find((d) => d.did === did);
        if (device) {
          await this._setCustomRoomCleaningMap(device, mapId, areaInfo, mapName);
        }
      } else {
        this.log.debug(
          `custom-room-cleaning: map-${mapId} channel does not exist yet and no room data is cached for it, skipping rename`,
        );
      }
    }
    await this.updateActiveMapStates(did);
  }

  // Rebuilds common.states of remote.custom-room-cleaning.active-map from all currently known maps
  // (key = map id as string, value = "<mapName> (<id>)"). The stored/written value stays the raw id.
  async updateActiveMapStates(did) {
    const activeMapPath = `${did}.remote.custom-room-cleaning.active-map`;
    const activeMapObj = await this.getObjectAsync(activeMapPath);
    if (!activeMapObj) {
      return;
    }
    const mapNameStates = await this.getStatesAsync(`${did}.map.maps.*.mapName`);
    const states = {};
    for (const fullId of Object.keys(mapNameStates || {})) {
      const stateObj = mapNameStates[fullId];
      if (!stateObj || stateObj.val === null || stateObj.val === undefined) {
        continue;
      }
      const idParts = fullId.split('.');
      const mapId = idParts[idParts.length - 2];
      if (mapId === 'current') {
        // alias for the active map, not a selectable id in its own right
        continue;
      }
      states[mapId] = `${stateObj.val} (${mapId})`;
    }
    // extendObject would merge common.states instead of replacing it, leaving stale map ids
    // behind forever - so the already-loaded object is mutated in place and written back whole.
    activeMapObj.common.states = states;
    await this.setObjectAsync(activeMapPath, activeMapObj);
  }

  // Builds the "selects" array (device command payload) from the currently-checked room
  // checkboxes of one custom-room-cleaning map group (e.g. "map-53"). Room ids are only
  // meaningful within the map they were read from - callers must pass the map group whose
  // rooms should actually be cleaned, never mix roomIds across maps.
  async _buildCustomRoomCleaningSelects(did, mapGroup) {
    const cbStates = await this.getStatesAsync(`${did}.remote.custom-room-cleaning.${mapGroup}.*`);
    const suctionSt = await this.getStateAsync(`${did}.remote.suction-level`);
    const waterSt = await this.getStateAsync(`${did}.remote.water-volume`);
    const repeatsSt = await this.getStateAsync(`${did}.remote.custom-room-cleaning.repeats`);
    const suctionLevel = suctionSt ? Number(suctionSt.val) : 0;
    // water-volume (SIID 4-5) not present on all models (e.g. L40s Pro Ultra uses
    // wetness-level SIID 28-1 instead); 0 means the device applies its own global setting.
    const waterVolume = waterSt ? Number(waterSt.val) : 0;
    const repeatsRaw = repeatsSt && repeatsSt.val !== null && repeatsSt.val !== undefined ? Number(repeatsSt.val) : 1;
    const repeats = Number.isFinite(repeatsRaw) ? Math.min(3, Math.max(1, Math.round(repeatsRaw))) : 1;
    const selects = [];
    for (const cbId of Object.keys(cbStates)) {
      if (cbStates[cbId] && cbStates[cbId].val === true) {
        const cbObj = await this.getObjectAsync(cbId);
        if (cbObj && cbObj.native && cbObj.native.roomId !== undefined) {
          // 5. Feld muss bei Multi-Raum-Reinigung fest 1 sein, NICHT hochzaehlen - sonst
          // reinigt das Geraet (5th gen) nur den ersten ausgewaehlten Raum und ueberspringt
          // den Rest stillschweigend (siehe HA device.py: "Sending index other than 1
          // breaks the operation of 5th gen devices").
          selects.push([cbObj.native.roomId, repeats, suctionLevel, waterVolume, 1]);
        }
      }
    }

    // Sort selects by remote.cleaning-sequence.order if that
    // matches the current selection. This makes the room order
    // deterministic (the device honors the array order in selects),
    // independent of any cleanOrder MIoT call. The widget writes
    // the tap order into cleaning-sequence.order; scripts can set
    // it directly. If order is empty or its IDs don't match the
    // current selection, fall back to the natural iteration order.
    try {
      const _orderSt = await this.getStateAsync(`${did}.remote.cleaning-sequence.order`);
      const _orderRaw = _orderSt && _orderSt.val != null ? String(_orderSt.val) : '[]';
      const _order = JSON.parse(_orderRaw);
      if (Array.isArray(_order) && _order.length > 0) {
        const _selectedIds = new Set(selects.map(s => s[0]));
        const _orderSet = new Set(_order);
        const _allInOrder = selects.every(s => _orderSet.has(s[0]));
        const _allInSelected = _order.every(id => _selectedIds.has(id));
        if (_allInOrder && _allInSelected) {
          // exact match: reorder selects by _order
          const _byId = new Map(selects.map(s => [s[0], s]));
          selects.length = 0;
          for (const _id of _order) selects.push(_byId.get(_id));
          this.log.debug(
            `custom-room-cleaning: selects reordered per cleaning-sequence.order: ${JSON.stringify(_order)}`,
          );
        }
      }
    } catch (_e) {
      this.log.debug(`custom-room-cleaning: order read/parse failed, using natural selects order: ${_e.message}`);
    }

    return selects;
  }

  // Liefert den zuletzt bekannten rohen (bit-gepackten) Wert einer Compound-Property
  // (aktuell nur cleaning-mode 4-23) — normalerweise aus this.compoundRaw, befuellt durch
  // einen MQTT-Push (siehe _lazyCreateState). Ist noch keiner eingetroffen (z.B. direkt
  // nach Adapter-Neustart, bevor das Geraet von sich aus etwas zu diesem siid/piid
  // meldet), wird EINMALIG aktiv per HTTP get_properties nachgefragt — gezielt nur fuer
  // dieses eine siid/piid. Der bestehende Bulk-Poll (updateDevicesViaSpec) fragt ~50
  // Properties aus SIID 2/3/4 in einem Request ab und scheitert dabei fuer SIID 4 immer
  // mit code:80001 (im Log verifiziert, 2026-07-25) — ob das an der Buendelung liegt oder
  // wirklich an SIID 4 als Ganzes, war bislang ungetestet; ein einzelnes siid/piid ist ein
  // neuer, bisher unverifizierter Versuch (David-Live-Test noetig). Liefert undefined,
  // wenn auch das scheitert — Aufrufer muss dann abbrechen: einen Rohwert zu ERRATEN
  // (z.B. 0) wuerde die ungenutzten gepackten Bits (self-clean-area, humidity) im
  // Compound-Wert stillschweigend zerstoeren, siehe Kommentar am generischen
  // Schreibpfad in onStateChange.
  async _ensureRawCompound(did, siid, piid, key) {
    const cached = this.compoundRaw?.[did]?.[key];
    if (cached !== undefined) {
      return cached;
    }
    const result = await this.sendCommand({
      did,
      method: 'get_properties',
      params: [{ did, siid, piid, code: 0, updateTime: 0 }],
    });
    const entry =
      result && Array.isArray(result.result) && result.result.find((r) => r.siid === siid && r.piid === piid);
    if (!entry || entry.value === undefined) {
      return undefined;
    }
    this.compoundRaw[did] = this.compoundRaw[did] || {};
    this.compoundRaw[did][key] = entry.value;
    return entry.value;
  }

  // Liest den aktuellen Adapter-Wert von remote.<remoteId> und schickt ihn (oder, falls
  // kein sinnvoller Wert vorliegt, defaultValue) als eigenstaendiges Kommando ans Geraet —
  // Baustein fuer _preSendCleaningProperties() (cleaning-mode-Bug-Fix, siehe
  // WIDGET_SESSION_STATUS.md). Deckt die drei Schreib-Mechanismen ab, die unter den vier
  // betroffenen Properties vorkommen: einfache siid/piid-Werte (suction-level,
  // wetness-level/water-volume), die bit-gepackte cleaning-mode-Property (gleiche
  // Encode-Logik wie der generische onStateChange-Schreibpfad, inkl. _ensureRawCompound)
  // und die AutoSwitch-JSON-Eigenschaft (set-cleaning-route).
  // Existiert der State fuer dieses Geraet nicht (z.B. wetness-level auf einem Modell ohne
  // SIID 28, oder noch nicht lazy angelegt): still uebersprungen, kein Fehler. Gibt true
  // zurueck, wenn tatsaechlich etwas gesendet wurde.
  async _sendCleaningProperty(did, remoteId, defaultValue) {
    const stateId = `${did}.remote.${remoteId}`;
    const obj = await this.getObjectAsync(stateId);
    if (!obj || !obj.native) {
      return false;
    }
    const st = await this.getStateAsync(stateId);
    const raw = st && st.val !== null && st.val !== undefined ? Number(st.val) : NaN;
    const value = Number.isFinite(raw) ? raw : defaultValue;

    if (obj.native.autoSwitchKey) {
      await this.sendCommand({
        did,
        method: 'set_properties',
        params: [{ did, siid: 4, piid: 50, value: JSON.stringify({ k: obj.native.autoSwitchKey, v: value }) }],
      });
      this.log.info(`Pre-send ${remoteId}: AutoSwitch ${obj.native.autoSwitchKey}=${value}`);
      return true;
    }

    if (obj.native.siid === undefined || obj.native.piid === undefined) {
      return false;
    }
    const key = `${obj.native.siid}-${obj.native.piid}`;
    const compoundMeta = this.specMetaDict?.[did]?.[key];
    let writeValue = value;
    if (compoundMeta?.encode) {
      const rawCompound = await this._ensureRawCompound(did, obj.native.siid, obj.native.piid, key);
      if (rawCompound === undefined) {
        this.log.warn(`Pre-send ${remoteId} skipped: raw compound not available for ${key}`);
        return false;
      }
      const device = this.deviceArray.find((d) => String(d.did) === String(did));
      writeValue = compoundMeta.encode(value, rawCompound, device && this.deviceHasMopPadLifting(device));
      this.compoundRaw[did] = this.compoundRaw[did] || {};
      this.compoundRaw[did][key] = writeValue;
    }
    await this.sendCommand({
      did,
      method: 'set_properties',
      params: [{ did, siid: obj.native.siid, piid: obj.native.piid, value: writeValue }],
    });
    this.log.info(`Pre-send ${remoteId}: ${key}=${writeValue}`);
    return true;
  }

  // cleaning-mode-Bug-Fix (David-Live-Test 2026-07-25 bestaetigt, siehe
  // WIDGET_SESSION_STATUS.md): das Geraet uebernimmt bei Multi-Raum-Reinigung den globalen
  // Modus nur, wenn er kurz VOR dem eigentlichen Start-Kommando nochmal explizit gesetzt
  // wird — nicht einfach den zuletzt am Geraet aktiven Wert. Schickt die vier
  // Geraete-Properties, die den naechsten Reinigungsauftrag beeinflussen, sequenziell (mit
  // kurzer Pause dazwischen) ans Geraet, bevor der eigentliche custom-clean-Start folgt.
  // HA kennt/loest dieses Problem nicht (siehe HA-Referenz-Analyse) — eigener, live
  // verifizierter Fix. Jeder Schritt darf fuer sich scheitern oder uebersprungen werden
  // (_sendCleaningProperty faengt das ab) — dieser Vorlauf darf den eigentlichen Start nie
  // verhindern.
  async _preSendCleaningProperties(did) {
    const PAUSE_MS = 150;
    const pause = () => new Promise((resolve) => this.setTimeout(resolve, PAUSE_MS));

    await this._sendCleaningProperty(did, 'suction-level', 1); // 1 = Standard
    await pause();

    // wetness-level (SIID 28-1, z.B. L40s Pro Ultra) bevorzugt, water-volume (SIID 4-5)
    // als Fallback fuer Geraete ohne wetness-level — gleiche Unterscheidung wie in
    // reinigung.js und _buildCustomRoomCleaningSelects().
    const wetnessSent = await this._sendCleaningProperty(did, 'wetness-level', 16); // Mitte von 1-32
    if (!wetnessSent) {
      await this._sendCleaningProperty(did, 'water-volume', 2); // 2 = Medium
    }
    await pause();

    await this._sendCleaningProperty(did, 'cleaning-mode', 0); // 0 = Saugen
    await pause();

    await this._sendCleaningProperty(did, 'set-cleaning-route', 1); // 1 = Standard
    await pause();
  }

  async _lazyCreateState(did, siid, piid, value) {
    const key = `${siid}-${piid}`;
    const path = this.specPropsToIdDict[did]?.[key];
    if (!path) return null;

    const meta = this.specMetaDict?.[did]?.[key];

    if (!this.createdStates.has(path)) {
      const name = meta?.nameKey ? I18n.getTranslatedObject(meta.nameKey) : path;
      let resolvedStates = meta?.states;
      if (!resolvedStates && meta?.stateKeys) {
        resolvedStates = {};
        for (const [k, stateKey] of Object.entries(meta.stateKeys)) {
          resolvedStates[k] = I18n.translate(stateKey);
        }
      }
      await this.extendObject(path, {
        type: 'state',
        common: {
          name,
          type: meta?.type ?? 'mixed',
          role: meta?.role ?? 'state',
          read: true,
          write: meta?.write ?? false,
          unit: meta?.unit || '',
          ...(resolvedStates ? { states: resolvedStates } : {}),
          ...(meta?.min !== undefined ? { min: meta.min } : {}),
          ...(meta?.max !== undefined ? { max: meta.max } : {}),
        },
        native: { siid, piid, did },
      });
      this.createdStates.add(path);
    }

    if (value != null) {
      let val = value;
      if (meta?.decode) {
        this.compoundRaw[did] = this.compoundRaw[did] || {};
        this.compoundRaw[did][key] = value;
        const decodeDevice = this.deviceArray.find((d) => String(d.did) === String(did));
        val = meta.decode(value, decodeDevice && this.deviceHasMopPadLifting(decodeDevice), decodeDevice);
        if (key === '27-1' && value === 1 && isR2253Model(decodeDevice)) {
          this.log.debug(
            `[TANK] clean-water-tank-status Rohwert 1 (r2253, ${decodeDevice.model}, did=${did}) - ` +
              'theoretisch "voll aber draussen" (Uebergangs-/Fehlerzustand), wird wie Rohwert 0 behandelt (Issue #126)',
          );
        }
      }
      // Manche Properties (z.B. stream-status 10001-1) liefern einen rein numerischen
      // String statt einer Zahl, obwohl der Datenpunkt als type:number definiert ist.
      // Nur konvertieren, wenn der Wert tatsaechlich ein reiner Ziffernstring ist - sonst
      // unveraendert durchreichen (kein Raten bei anderen Formaten).
      const finalVal = typeof val === 'object'
        ? JSON.stringify(val)
        : (meta?.type === 'boolean' && (val === 0 || val === 1)) ? val !== 0
          : (meta?.type === 'number' && typeof val === 'string' && /^-?\d+$/.test(val)) ? Number(val)
            : val;
      this.setState(path, finalVal, true);

      if (meta?.deriveStates) {
        for (const d of meta.deriveStates) {
          const derivedPath = `${did}.status.${d.id}`;
          try {
            if (!this.createdStates.has(derivedPath)) {
              await this.extendObject(derivedPath, {
                type: 'state',
                common: {
                  name: d.nameKey ? I18n.getTranslatedObject(d.nameKey) : derivedPath,
                  type: d.type,
                  role: d.role,
                  read: true,
                  write: false,
                },
                native: { did },
              });
              this.createdStates.add(derivedPath);
            }
            this.setState(derivedPath, d.compute(finalVal), true);
          } catch (e) {
            this.log.warn(`Fehler bei abgeleitetem State ${derivedPath}: ${e.message}`);
          }
        }
      }
    }
    return path;
  }

  async extractRemotesFromSpec(device) {
    const spec = this.specs[device.spec_type];
    this.log.info(`Extracting remotes from spec for ${device.model} ${spec.description}`);
    this.log.info(
      'You can detailed information about status and remotes here: http://www.merdok.org/miotspec/?model=' +
        device.model,
    );
    let siid = 0;
    this.specStatusDict[device.did] = [];
    this.specActionsToIdDict[device.did] = {};
    this.specPropsToIdDict[device.did] = {};
    if (this.isMower(device)) {
      await this.createMowerRemotes(device);
      return;
    }
    if (this.isVacuum(device)) {
      await this.createVacuumRemotes(device);
      return;
    }
    for (const service of spec.services) {
      if (service.iid) {
        siid = service.iid;
      } else {
        siid++;
      }
      const typeArray = service.type.split(':');
      if (typeArray[3] === 'device-information') {
        continue;
      }
      if (!service.properties) {
        this.log.warn(`No properties for ${device.model} ${service.description} cannot extract information`);
        continue;
      }
      try {
        const propertyNameMap = this.isMower(device)
          ? { ...PROPERTY_NAME_MAP, ...MOWER_PROPERTY_NAME_MAP }
          : PROPERTY_NAME_MAP;
        let piid = 0;
        for (const property of service.properties) {
          if (property.iid) {
            piid = property.iid;
          } else {
            piid++;
          }
          const siidPiid = `${siid}-${piid}`;
          if (this.isMower(device)) {
            const mowerAllowProps = [
              '2-1',
              '2-2',
              '2-3',
              '3-1',
              '3-2',
              '4-1',
              '4-2',
              '4-3',
              '4-7',
              '4-14',
              '4-18',
              '4-21',
              '4-22',
              '4-23',
              '4-26',
              '4-27',
              '4-30',
              '4-35',
              '5-1',
              '5-2',
              '5-3',
              '8-1',
              '8-2',
              '8-3',
              '8-4',
              '12-1',
              '12-2',
              '12-3',
              '12-4',
            ];
            if (!mowerAllowProps.includes(siidPiid)) {
              this.log.debug(`Skipping property ${siidPiid} for mower (not in whitelist)`);
              continue;
            }
          }
          const remote = {
            siid: siid,
            piid: piid,
            did: device.did,
            model: device.model,
            name: propertyNameMap[siidPiid]
              ? propertyNameMap[siidPiid] + ' ' + siidPiid
              : service.description + ' - ' + property.description + ' ' + siidPiid,
            type: property.type,
            access: property.access,
          };
          const typeName = property.type.split(':')[3];
          let path = 'status';
          let write = false;

          if (property.access.includes('write')) {
            path = 'remote';
            write = true;
          }

          const [type, role] = this.getRole(property.format, write, property['value-range']);
          this.log.debug(`Found remote for ${device.model} ${service.description} ${property.description}`);

          await this.extendObject(device.did + '.' + path, {
            type: 'channel',
            common: {
              name: path + ' extracted from Spec definition',
            },
            native: {},
          });
          if (path === 'remote') {
            await this.extendObject(device.did + '.' + path + '.customCommand', {
              type: 'state',
              common: {
                name: 'Send Custom command via Spec',
                type: 'string',
                role: 'json',
                def: `{
            "aiid": 9,
            "in": [
                {
                    "order": 4,
                    "region": [
                        1
                    ],
                    "type": "order"
                }
            ],
            "siid": 5
        }`,
                write: true,
                read: true,
              },
              native: {},
            });
          }
          const states = {};
          if (property['value-list']) {
            for (const value of property['value-list']) {
              states[value.value] = value.description;
            }
          }
          let unit;
          if (property.unit && property.unit !== 'none') {
            unit = property.unit;
          }

          // Override max constraint for fault properties
          const minValue = property['value-range'] ? property['value-range'][0] : undefined;
          let maxValue = property['value-range'] ? property['value-range'][1] : undefined;

          // Check if this is a fault property and remove max constraint
          if (
            typeName.toLowerCase().includes('fault') ||
            property.description.toLowerCase().includes('fault') ||
            service.description.toLowerCase().includes('fault')
          ) {
            this.log.debug(`Removing max constraint for fault property: ${typeName}`);
            maxValue = undefined; // Remove max constraint entirely for fault codes
          }

          await this.extendObject(device.did + '.' + path + '.' + typeName, {
            type: 'state',
            common: {
              name: remote.name || '',
              type: 'mixed',
              role: role,
              unit: unit,
              min: minValue,
              max: maxValue,
              states: property['value-list'] ? states : undefined,
              write: write,
              read: true,
            },
            native: {
              siid: siid,
              piid: piid,
              did: device.did,
              model: device.model,
              name: service.description + ' ' + property.description,
              type: property.type,
              access: property.access,
            },
          });
          if (property.access.includes('notify')) {
            if (!this.isMower(device) || remote.siid <= 3) {
              this.specStatusDict[device.did].push({
                did: device.did,
                siid: remote.siid,
                code: 0,
                piid: remote.piid,
                updateTime: 0,
              });
            }
          }
          this.specPropsToIdDict[device.did][remote.siid + '-' + remote.piid] =
            device.did + '.' + path + '.' + typeName;
        }
        //extract actions
        let aiid = 0;
        if (service.actions) {
          for (const action of service.actions) {
            if (action.iid) {
              aiid = action.iid;
            } else {
              aiid++;
            }
            const remote = {
              siid: siid,
              aiid: aiid,
              did: device.did,
              model: device.model,
              name: service.description + ' ' + action.description + ' ' + service.iid + '-' + action.iid,
              type: action.type,
              access: action.access,
            };
            const typeName = action.type.split(':')[3];
            const path = 'remote';
            const write = true;
            let [type, role] = this.getRole(action.format, write, action['value-range']);
            this.log.debug(`Found actions for ${device.model} ${service.description} ${action.description}`);
            await this.extendObject(device.did + '.' + path, {
              type: 'channel',
              common: {
                name: 'Remote Controls extracted from Spec definition',
              },
              native: {},
            });
            this.extendObject(device.did + '.' + path + '.fetchMap', {
              type: 'state',
              common: {
                name: 'Fetch Map from Device',
                type: 'boolean',
                role: 'button',
                write: true,
                read: false,
                def: false,
              },
              native: {},
            });
            const states = {};
            if (action['value-list']) {
              for (const value of action['value-list']) {
                states[value.value] = value.description;
              }
            }
            let def = '[]';
            if (action.in.length) {
              remote.name = remote.name + ' in[';

              for (const inParam of action.in) {
                type = 'string';
                role = 'text';
                def = JSON.stringify(action.in);
                const prop = service.properties.filter((obj) => {
                  return obj.iid === inParam;
                });
                if (prop.length > 0) {
                  remote.name = remote.name + prop[0].description + '';
                }
                if (action.in.indexOf(inParam) !== action.in.length - 1) {
                  remote.name = remote.name + ',';
                }
              }

              remote.name = remote.name + ']';
            }

            if (action.out.length) {
              remote.name = remote.name + ' out[';

              for (const outParam of action.out) {
                const prop = service.properties.filter((obj) => {
                  return obj.iid === outParam;
                });
                if (prop.length > 0) {
                  remote.name = remote.name + prop[0].description;
                }
                if (action.out.indexOf(outParam) !== action.out.length - 1) {
                  remote.name = remote.name + ',';
                }
              }
              remote.name = remote.name + ']';
            }
            let unit;
            if (action.unit && action.unit !== 'none') {
              unit = action.unit;
            }

            // Override max constraint for fault actions
            const minActionValue = action['value-range'] ? action['value-range'][0] : undefined;
            let maxActionValue = action['value-range'] ? action['value-range'][1] : undefined;

            // Check if this is a fault action and remove max constraint
            if (
              typeName.toLowerCase().includes('fault') ||
              action.description.toLowerCase().includes('fault') ||
              service.description.toLowerCase().includes('fault')
            ) {
              this.log.debug(`Removing max constraint for fault action: ${typeName}`);
              maxActionValue = undefined; // Remove max constraint entirely for fault codes
            }

            await this.extendObject(device.did + '.' + path + '.' + typeName, {
              type: 'state',
              common: {
                name: remote.name || '',
                type: 'mixed',
                role: role,
                unit: unit,
                min: minActionValue,
                max: maxActionValue,
                states: action['value-list'] ? states : undefined,
                write: write,
                read: true,
                def: def != null ? def : undefined,
              },
              native: {
                siid: siid,
                aiid: aiid,
                did: device.did,
                model: device.model,
                in: action.in,
                out: action.out,
                name: service.description + ' ' + action.description,
                type: action.type,
                access: action.access,
              },
            });
            this.specActionsToIdDict[device.did][service.iid + '-' + action.iid] =
              device.did + '.' + path + '.' + typeName;
          }
        }
      } catch (error) {
        this.log.error('Error while extracting spec for ' + device.model);
        this.log.error(error);
        this.log.error(error.stack);
        this.log.info(JSON.stringify(service));
      }
    }
  }
  async updateDevicesViaSpec() {
    for (const device of this.deviceArray) {
      if (isSF25(device)) {
        if (this.sf25.busy?.has(String(device.did))) continue;
        try {
          await this.sf25.updateSF25(device);
        } catch (error) {
          this.log.debug(`SF25 poll failed: ${error.message}`);
        }
        continue;
      }
      if (this.config.getMap && !this.isMower(device)) {
        this.getMap(device);
      }
      if (this.specStatusDict[device.did]) {
        //split array in chunks of 50
        const chunkSize = 50;
        for (let i = 0; i < this.specStatusDict[device.did].length; i += chunkSize) {
          const chunk = this.specStatusDict[device.did].slice(i, i + chunkSize);

          const requestId = Math.floor(Math.random() * 9000) + 1000;
          const data = {
            did: device.did,
            id: requestId,
            data: {
              did: device.did,
              id: requestId,
              method: 'get_properties',
              params: chunk,
              from: 'XXXXXX',
            },
          };
          await this.requestClient({
            method: 'post',
            url: `https://${this.brand.domain}/dreame-iot-com-${this.brand.iotComPrefix}/device/sendCommand`,
            headers: this.getHeaders(),
            data: data,
          })
            .then(async (res) => {
              if (res.data.code !== 0) {
                if (res.data.code === -8 || res.data.code === 80001) {
                  // Device did not answer — this is the offline signal (80001 is
                  // "device may be offline, command timed out"). Stays on debug;
                  // the single user-facing line comes from the state transition.
                  await this._updateReachability(device, false);
                  this.log.debug(
                    `Error getting spec update for ${device.name || device.model} (${device.did}) with ${JSON.stringify(data)}`,
                  );

                  this.log.debug(JSON.stringify(res.data));
                  return;
                }
                this.log.info(
                  `Error getting spec update for ${device.name || device.model} (${device.did}) with ${JSON.stringify(data)}`,
                );
                this.log.debug(JSON.stringify(res.data));
                return;
              }
              // Device answered — reachability confirmed.
              await this._updateReachability(device, true);
              this.log.debug(JSON.stringify(res.data));
              for (const element of res.data.data.result) {
                const path = await this._lazyCreateState(
                  device.did, element.siid, element.piid, element.value,
                );
                if (path) {
                  this.log.debug(
                    `Set ${path} to ${typeof element.value === 'object' ? JSON.stringify(element.value) : element.value}`,
                  );
                } else {
                  // Fallback for unknown siid-piid: status-only (no remote.*).
                  // HTTP/MQTT responses carry no access/write flag, so we cannot
                  // determine writability — only expose as read-only status state.
                  this.log.debug(`No path found for ${device.did} ${element.siid}-${element.piid}`);
                  const statusPath = `${device.did}.status.${element.siid}-${element.piid}`;
                  await this.extendObject(statusPath, {
                    type: 'state',
                    common: { name: statusPath, type: 'mixed', role: 'state', write: false, read: true },
                    native: {},
                  });
                  if (element.value != null) {
                    this.setState(statusPath, JSON.stringify(element.value), true);
                  }
                }
              }
            })
            .catch((error) => {
              if (error.response && error.response.status === 401) {
                this.log.debug(JSON.stringify(error.response.data));
                this.log.info('Receive 401 error. Refresh Token in 60 seconds');
                this.refreshTokenTimeout && this.clearTimeout(this.refreshTokenTimeout);
                this.refreshTokenTimeout = this.setTimeout(() => {
                  this.refreshToken();
                }, 1000 * 60);
              }
              // Other errors already logged by axios-retry onMaxRetryTimesExceeded
            });
        }
      }
    }
  }
  getRole(element, write, valueRange) {
    if (!element) {
      return ['string', 'json'];
    }
    if (element === 'bool' && !write) {
      return ['boolean', 'indicator'];
    }
    if (element === 'bool' && write) {
      return ['boolean', 'switch'];
    }
    if ((element.indexOf('int') !== -1 || valueRange) && !write) {
      return ['number', 'value'];
    }
    if ((element.indexOf('int') !== -1 || valueRange) && write) {
      return ['number', 'level'];
    }
    return ['string', 'text'];
  }
  async connectMqtt() {
    if (this.mqttClient) {
      this.mqttClient.end();
    }
    const url = (this.deviceArray[0] && this.deviceArray[0].bindDomain) || this.brand.mqttFallback;
    this.mqttClient = mqtt.connect('mqtts://' + url, {
      clientId: 'p_' + crypto.randomBytes(8).toString('hex'),
      username: this.session.uid,
      password: this.session.access_token,
      rejectUnauthorized: false,
      reconnectPeriod: 10000,
    });
    this.mqttClient.on('connect', () => {
      this.log.info('Connected to MQTT');
      for (const device of this.deviceArray) {
        if (isSF25(device)) {
          try {
            if (device.bindDomain && device.bindDomain !== url) {
              this.log.warn('SF25 uses a different MQTT broker; using polling for this device');
              continue;
            }
            this.mqttClient?.subscribe(sf25StatusTopic(device));
          } catch (error) {
            this.log.warn(error.message + '; SF25 will use polling');
          }
          continue;
        }
        this.mqttClient.subscribe(`/status/${device.did}/${this.session.uid}/${device.model}/eu/`);
      }
    });
    this.mqttClient.on('message', async (topic, message) => {
      // message is Buffer
      this.log.debug(topic.toString());
      this.log.debug(message.toString());
      /*
            {"id":92,"did":XXXXXX,"data":{"id":92,"method":"properties_changed","params":[{"did":"XXXXX","siid":2,"piid":6,"value":1},{"did":"XXXXX","siid":4,"piid":23,"value":5121}]}}
            */
      try {
        message = JSON.parse(message.toString());
        //this.log.info(' Get Message:' + JSON.stringify(message));
      } catch (error) {
        // Large status messages from Dreame MQTT broker are truncated at 4096 bytes server-side
        // This is a known limitation - log as info instead of error
        this.log.info(`MQTT message JSON parse failed (likely truncated by server): ${error.message}`);
        return;
      }
      if (message.data && message.data.method === 'properties_changed') {
        const messageDid = String(message.did || message.data.did || '');
        const sf25Did = messageDid || topic.toString().split('/')[2];
        const sf25Device = this.deviceArray.find((d) => isSF25(d) && String(d.did) === sf25Did);
        if (sf25Device) {
          await this.sf25._sf25ApplyProperties(sf25Device, /** @type {any} */ (message).data.params, true);
          return;
        }
        for (const element of message.data.params) {
          const did = String(element.did || messageDid);
          // Eigenschaftsspeicher fuellen + Listener feuern — 1:1 die Stelle, an der HA
          // seine self.listen(...)-Callbacks ausloest: sobald der Wert per MQTT ankommt,
          // synchron, mit altem UND neuem Wert. Bewusst VOR der spec-Pruefung, damit der
          // Speicher unabhaengig davon ist, ob fuer die Eigenschaft ein State existiert.
          this._propertyChanged(did, element.siid, element.piid, element.value);
          if (!this.specPropsToIdDict[did]) {
            this.log.debug(`No spec found for ${did}`);
            continue;
          }
          if (JSON.stringify(element.siid) === '6' && JSON.stringify(element.piid) === '1') {
            //this.log.info(' Map data:' + JSON.stringify(element.value));
            if (this.config.getMap || this.firstStart) {
              this.firstStart = false;
              // value is normally a base64-url string; only stringify if it isn't
              const encode = typeof element.value === 'string' ? element.value : JSON.stringify(element.value);
              const mappath = `${did}` + '.map.';
              // Kartenpaket in den Zusammenbau geben (Rumpf in lib/mapController.js).
              await this._kartenPaketEmpfangen(did, encode);
              this.setMapInfos(encode, mappath).catch((err) => this.log.warn('setMapInfos failed: ' + err.message));
            }
          }
          const device = this.deviceArray.find((d) => String(d.did) === did);
          // Raum-Einstellungen nachladen, wenn die App etwas geaendert hat (6-3).
          // Rumpf in lib/mapController.js.
          this._cleansetNachladenPruefen(did, device, element);
          if (this.isMower(device) && element.siid === 1 && element.piid === 4) {
            if (Array.isArray(element.value) && element.value.length >= 7) {
              const buf = Buffer.from(element.value);
              if (buf[0] !== 0xce) continue;
              const x = ((buf[3] << 28) | (buf[2] << 20) | (buf[1] << 12)) >> 12;
              const y = ((buf[5] << 24) | (buf[4] << 16) | (buf[3] << 8)) >> 12;
              const angle = buf.length > 6 ? Number(((buf[6] / 255) * 360).toFixed(2)) : 0;
              this.mowerRobotPos = this.mowerRobotPos || {};
              this.mowerRobotPos[did] = { x: x * 10, y: y * 10, angle };
              const basePath = `${did}.status`;
              await this.extendObject(basePath + '.robot-position', {
                type: 'state',
                common: { name: I18n.getTranslatedObject('mower.binary.robot-position'), type: 'string', role: 'json', read: true, write: false },
                native: {},
              });
              this.setState(basePath + '.robot-position', JSON.stringify({ x: x * 10, y: y * 10, angle }), true);
              if (buf.length >= 32) {
                const task = buf.slice(22, 32);
                const regionId = task[0];
                const taskId = task[1];
                const percent = ((task[3] << 8) | task[2]) / 100;
                const total = ((task[6] << 16) | (task[5] << 8) | task[4]) / 100;
                const finish = ((task[9] << 16) | (task[8] << 8) | task[7]) / 100;
                await this.extendObject(basePath + '.mowing-progress', {
                  type: 'state',
                  common: {
                    name: I18n.getTranslatedObject('mower.binary.mowing-progress'),
                    type: 'number',
                    role: 'value',
                    unit: '%',
                    read: true,
                    write: false,
                  },
                  native: {},
                });
                this.setState(basePath + '.mowing-progress', percent, true);
                await this.extendObject(basePath + '.mowed-area', {
                  type: 'state',
                  common: {
                    name: I18n.getTranslatedObject('mower.binary.mowed-area'),
                    type: 'number',
                    role: 'value',
                    unit: 'm²',
                    read: true,
                    write: false,
                  },
                  native: {},
                });
                this.setState(basePath + '.mowed-area', finish, true);
                await this.extendObject(basePath + '.total-mow-area-task', {
                  type: 'state',
                  common: {
                    name: I18n.getTranslatedObject('mower.binary.total-mow-area-task'),
                    type: 'number',
                    role: 'value',
                    unit: 'm²',
                    read: true,
                    write: false,
                  },
                  native: {},
                });
                this.setState(basePath + '.total-mow-area-task', total, true);
                await this.extendObject(basePath + '.mowing-task', {
                  type: 'state',
                  common: {
                    name: I18n.getTranslatedObject('mower.binary.mowing-task'),
                    type: 'string',
                    role: 'json',
                    read: true,
                    write: false,
                  },
                  native: {},
                });
                this.setState(
                  basePath + '.mowing-task',
                  JSON.stringify({ regionId, taskId, percent, total, finish }),
                  true,
                );
              }
            }
            continue;
          }
          if (this.isMower(device) && element.siid === 1 && element.piid === 1) {
            if (Array.isArray(element.value) && element.value.length >= 20) {
              const buf = Buffer.from(element.value);
              if (buf[0] !== 0xce || buf[19] !== 0xce) continue;
              const errorCode = buf.readUInt32LE(1);
              const battery = buf[11] & 0x7f;
              const chargingLive = (buf[11] & 0x80) >> 7;
              const robotState = buf[14];
              const locationState = robotState & 3;
              const dockingState = (robotState & 28) >> 2;
              const pinState = (robotState & 32) >> 5;
              const unDocking = (robotState & 64) >> 6;
              const cameraState = (robotState & 128) >> 7;
              const wifiRssi = buf[17] > 127 ? buf[17] - 256 : buf[17];
              const lteRssi = buf[18] > 127 ? buf[18] - 256 : buf[18];
              const bleRssi = buf[16] > 127 ? buf[16] - 256 : buf[16];
              const DockingNames = [
                'IN_STATION',
                'OUT_OF_STATION',
                'PAUSE_DOCKING',
                'FINISH_DOCKING',
                'DOCKING_FAILED',
                'DOCKING_IN_BASE',
              ];
              const basePath = `${did}.status`;
              if (dockingState === 0 && this.mowerRobotPos && this.mowerRobotPos[did]) {
                this.mowerDockPos = this.mowerDockPos || {};
                this.mowerDockPos[did] = { ...this.mowerRobotPos[did] };
                await this.extendObject(basePath + '.dock-position', {
                  type: 'state',
                  common: {
                    name: I18n.getTranslatedObject('mower.binary.dock-position'),
                    type: 'string',
                    role: 'json',
                    read: true,
                    write: false,
                  },
                  native: {},
                });
                this.setState(basePath + '.dock-position', JSON.stringify(this.mowerDockPos[did]), true);
              }
              await this.extendObject(basePath + '.docking-state', {
                type: 'state',
                common: {
                  name: I18n.getTranslatedObject('mower.binary.docking-state'),
                  type: 'string',
                  role: 'text',
                  read: true,
                  write: false,
                  states: {
                    0: I18n.translate('mower.docking-state.IN_STATION'),
                    1: I18n.translate('mower.docking-state.OUT_OF_STATION'),
                    2: I18n.translate('mower.docking-state.PAUSE_DOCKING'),
                    3: I18n.translate('mower.docking-state.FINISH_DOCKING'),
                    4: I18n.translate('mower.docking-state.DOCKING_FAILED'),
                    5: I18n.translate('mower.docking-state.DOCKING_IN_BASE'),
                  },
                },
                native: {},
              });
              this.setState(basePath + '.docking-state', DockingNames[dockingState] || String(dockingState), true);
              await this.extendObject(basePath + '.location-state', {
                type: 'state',
                common: {
                  name: I18n.getTranslatedObject('mower.binary.location-state'),
                  type: 'number',
                  role: 'value',
                  read: true,
                  write: false,
                },
                native: {},
              });
              this.setState(basePath + '.location-state', locationState, true);
              await this.extendObject(basePath + '.pin-state', {
                type: 'state',
                common: { name: I18n.getTranslatedObject('mower.binary.pin-state'), type: 'number', role: 'value', read: true, write: false },
                native: {},
              });
              this.setState(basePath + '.pin-state', pinState, true);
              await this.extendObject(basePath + '.undocking', {
                type: 'state',
                common: { name: I18n.getTranslatedObject('mower.binary.undocking'), type: 'number', role: 'value', read: true, write: false },
                native: {},
              });
              this.setState(basePath + '.undocking', unDocking, true);
              await this.extendObject(basePath + '.camera-state', {
                type: 'state',
                common: { name: I18n.getTranslatedObject('mower.binary.camera-state'), type: 'number', role: 'value', read: true, write: false },
                native: {},
              });
              this.setState(basePath + '.camera-state', cameraState, true);
              await this.extendObject(basePath + '.error-code-binary', {
                type: 'state',
                common: {
                  name: I18n.getTranslatedObject('mower.binary.error-code-binary'),
                  type: 'number',
                  role: 'value',
                  read: true,
                  write: false,
                },
                native: {},
              });
              this.setState(basePath + '.error-code-binary', errorCode, true);
              await this.extendObject(basePath + '.battery-level-live', {
                type: 'state',
                common: {
                  name: I18n.getTranslatedObject('mower.binary.battery-level-live'),
                  type: 'number',
                  role: 'value.battery',
                  unit: '%',
                  read: true,
                  write: false,
                },
                native: {},
              });
              if (battery <= 100) {
                this.setState(basePath + '.battery-level-live', battery, true);
              }
              await this.extendObject(basePath + '.charging-live', {
                type: 'state',
                common: {
                  name: I18n.getTranslatedObject('mower.binary.charging-live'),
                  type: 'number',
                  role: 'value',
                  read: true,
                  write: false,
                  states: { 0: I18n.translate('common.not-charging'), 1: I18n.translate('common.charging') },
                },
                native: {},
              });
              this.setState(basePath + '.charging-live', chargingLive, true);
              await this.extendObject(basePath + '.wifi-rssi', {
                type: 'state',
                common: {
                  name: I18n.getTranslatedObject('mower.binary.wifi-rssi'),
                  type: 'number',
                  role: 'value',
                  unit: 'dBm',
                  read: true,
                  write: false,
                },
                native: {},
              });
              this.setState(basePath + '.wifi-rssi', wifiRssi, true);
              await this.extendObject(basePath + '.lte-rssi', {
                type: 'state',
                common: {
                  name: I18n.getTranslatedObject('mower.binary.lte-rssi'),
                  type: 'number',
                  role: 'value',
                  unit: 'dBm',
                  read: true,
                  write: false,
                },
                native: {},
              });
              this.setState(basePath + '.lte-rssi', lteRssi, true);
              await this.extendObject(basePath + '.ble-rssi', {
                type: 'state',
                common: {
                  name: I18n.getTranslatedObject('mower.binary.ble-rssi'),
                  type: 'number',
                  role: 'value',
                  unit: 'dBm',
                  read: true,
                  write: false,
                },
                native: {},
              });
              this.setState(basePath + '.ble-rssi', bleRssi, true);
            }
            continue;
          }
          if (this.isMower(device) && element.siid === 1) {
            continue;
          }
          if (this.isMower(device) && element.siid === 99 && element.piid === 20) {
            this.log.info('3D map upload complete for ' + did);
            await this.setState(did + '.status.3dmap-progress', 100, true);
            this.fetch3DMapUrl(device);
            continue;
          }
          if (this.isMower(device) && element.siid === 2 && element.piid === 1) {
            const mowingStates = [1, 3, 5, 11];
            const isMowing = mowingStates.includes(element.value);
            if (isMowing && !this.mowerMapInterval) {
              this.log.info(`Mower ${did} started mowing (status=${element.value}), starting map polling`);
              this.getMowerMap(device);
              this.mowerMapInterval = this.setInterval(() => {
                this.getMowerMap(device);
              }, 30 * 1000);
            } else if (!isMowing && this.mowerMapInterval) {
              this.log.info(`Mower ${did} stopped mowing (status=${element.value}), stopping map polling`);
              this.clearInterval(this.mowerMapInterval);
              this.mowerMapInterval = null;
              this.getMowerMap(device);
              this.setTimeout(() => this.loadMowerHistory(device), 5000);
            }
          }
          // Plugin: prop.2.51 triggers loadSettingData() → getCFG() (L181455-181457)
          if (this.isMower(device) && element.siid === 2 && element.piid === 51) {
            this.loadMowerSettings(device);
          }
          // AutoSwitch (4-50): parse JSON flags into individual states
          if (this.isMower(device) && element.siid === 4 && element.piid === 50) {
            this.parseAutoSwitch(did, element.value);
          }
          if (this.isVacuum(device) && element.siid === 4 && element.piid === 50) {
            this.parseVacuumAutoSwitch(did, element.value);
          }
          // Shortcuts (4-48): parse base64 names and running state
          if ((this.isMower(device) || this.isVacuum(device)) && element.siid === 4 && element.piid === 48) {
            this.parseShortcuts(did, element.value);
          }
          // Lazy create + setState für Properties mit bekannter Metadaten-Definition
          const lazyPath = await this._lazyCreateState(did, element.siid, element.piid, element.value);
          if (!lazyPath) {
            // Fallback für völlig unbekannte siid-piid (kein Eintrag in specPropsToIdDict).
            // Kein remote.* — MQTT properties_changed trägt kein access/write-Flag,
            // Schreibbarkeit ist unbekannt. Nur read-only status.* anlegen.
            this.log.debug(`No path found for ${did} ${element.siid}-${element.piid}`);
            const statusPath = `${did}.status.${element.siid}-${element.piid}`;
            await this.extendObject(statusPath, {
              type: 'state',
              common: {
                name: statusPath,
                type: 'mixed',
                role: 'state',
                write: false,
                read: true,
              },
              native: {},
            });
            if (element.value != null) {
              this.setState(statusPath, JSON.stringify(element.value), true);
            }
          }
        }
      }
    });
    this.mqttClient.on('error', async (error) => {
      const errorMessage = error.message || String(error);
      if (errorMessage.includes('ECONNRESET')) {
        this.log.info('MQTT connection reset, reconnecting...');
      } else if (errorMessage.includes('Not authorized')) {
        this.log.error('Not authorized to connect to MQTT');
        this.setState('info.connection', false, true);
        await this.refreshToken();
      } else {
        this.log.error('MQTT error: ' + errorMessage);
      }
    });
    this.mqttClient.on('close', () => {
      this.log.info('MQTT Connection closed');
    });
  }
  uncompress(In_Compressed) {
    if (typeof In_Compressed !== 'string' || !In_Compressed.length) {
      return null;
    }
    const input_Raw = In_Compressed.replace(/-/g, '+').replace(/_/g, '/');
    const encodedData = Buffer.from(input_Raw, 'base64');
    if (!encodedData.length) {
      return null;
    }
    let decode;
    try {
      decode = zlib.inflateSync(encodedData);
    } catch (err) {
      const preview = In_Compressed.slice(0, 100);
      this.log.warn('Map payload inflate failed (' + err.message + '), first 100 chars: ' + preview);
      return null;
    }
    return decode.toString().match(/[{\[]{1}([,:{}\[\]0-9.\-+Eaeflnr-u \n\r\t]|".*?")+[}\]]{1}/gis);
  }
  // An dieser Stelle standen bis zum Umbau die Karten-Hilfsmethoden dieses Forks
  // (_diagFrame, _propertyChanged, _deviceStatus, _mapPropertyChanged, _taskStatusChanged,
  // _refreshMap, _writeMerged, _downloadMapB64, _checkVslamSupport). Sie kommen im Original
  // nicht vor, hier ist also nichts ersetzt worden. Sie liegen jetzt in
  // lib/mapController.js und werden am Dateiende an diese Klasse geheftet — aufrufbar
  // unveraendert als this._diagFrame(...) usw.
  async setMapInfos(In_Compressed, In_path, vorgeparst) {
    // vorgeparst: bereits entpacktes und geparstes Karten-Objekt. Damit benutzt der
    // Nachladeweg dieses Forks (lib/mapController.js -> _applyCleansetFromInflated) diese
    // Funktion ein zweites Mal, statt ihren Inhalt zu kopieren. Reicht man nur
    // { cleanset: … } herein, schreibt die Schleife unten auch nur die Raum-Einstellungen.
    const jsondecode = vorgeparst ? true : this.uncompress(In_Compressed);
    if (!jsondecode) {
      return;
    }
    const jsonread = vorgeparst || ((_) => {
      try {
        return JSON.parse(jsondecode);
      } catch (err) {
        this.log.info('Error:' + err);
        return undefined;
      }
    })();
    if (!jsonread) {
      return;
    }
    await this.extendObject(In_path + 'cleanset', {
      type: 'channel',
      common: {
        name: 'Cleaning Settings',
      },
      native: {},
    });
    await this.setObjectNotExists(In_path + 'cleanset.Update', {
      type: 'state',
      common: {
        name: 'Update cleanset Path',
        type: 'boolean',
        role: 'switch',
        write: true,
        read: true,
      },
      native: {},
    });

    const CheckUObjectOb = await this.getStateAsync(In_path + 'cleanset.Update');
    if (CheckUObjectOb == null) {
      this.setState(In_path + 'cleanset.Update', true, true);
      CheckUObject = true;
    } else {
      CheckUObject = CheckUObjectOb.val;
    }

    await this.setObjectNotExists(In_path + 'cleanset.Start-Clean', {
      type: 'state',
      common: {
        name: 'start cleaning for the selected rooms',
        type: 'boolean',
        role: 'switch',
        write: true,
        read: true,
      },
      native: {},
    });

    const CheckSCObjectOb = await this.getStateAsync(In_path + 'cleanset.Start-Clean');
    if (CheckSCObjectOb == null) {
      this.setState(In_path + 'cleanset.Start-Clean', false, true);
      CheckSCObject = false;
    } else {
      CheckSCObject = CheckSCObjectOb.val;
    }

    await this.setObjectNotExists(In_path + 'cleanset.Restart', {
      type: 'state',
      common: {
        name: 'stop ongoing cleaning and start new cleaning',
        type: 'boolean',
        role: 'switch',
        write: true,
        read: true,
      },
      native: {},
    });

    const CheckRCObjectOb = await this.getStateAsync(In_path + 'cleanset.Restart');
    if (CheckRCObjectOb == null) {
      this.setState(In_path + 'cleanset.Restart', false, true);
      CheckRCObject = false;
    } else {
      CheckRCObject = CheckRCObjectOb.val;
    }

    for (const [key, value] of Object.entries(jsonread)) {
      //this.log.info(' decode Map JSON:' + `${key}: ${value}`);
      if (Object.prototype.toString.call(value) !== '[object Object]') {
        if (value != null) {
          const pathMap = In_path + key;
          if (MAP_COVER_NUMERIC_FIELDS.has(key)) {
            // Issue #141: konsistent auf number coercen, bevor Typ/Wert geschrieben werden -
            // sonst flackert common.type zwischen 'number' und 'string' (Dreame-Cloud liefert
            // diese Felder inkonsistent).
            const coerced = Number(value);
            if (Number.isNaN(coerced)) {
              this.log.debug(
                `[MAP-TYPE] ${key}: Wert "${value}" liess sich nicht in eine Zahl wandeln, Original-Verhalten (Issue #141)`,
              );
              await this.getType(value, pathMap);
              this.setState(pathMap, value, true);
            } else {
              await this.getType(coerced, pathMap);
              this.setState(pathMap, coerced, true);
            }
          } else {
            await this.getType(value, pathMap);
            if (typeof value === 'object' && value !== null) {
              this.setState(pathMap, JSON.stringify(value), true);
            } else {
              this.setState(pathMap, value, true);
            }
          }
        }
      }
      if (typeof value === 'object' && value !== null) {
        if (Object.prototype.toString.call(value) === '[object Object]') {
          for (const [Subkey, Subvalue] of Object.entries(value)) {
            //this.log.info(' decode subkey ' + key + ' ==> ' + `${Subkey}: ${Subvalue}`);
            if (value != null) {
              const pathMap = In_path + key + '.' + Subkey;
              if (pathMap.toString().indexOf('.cleanset') != -1) {
                const _mapDid = In_path.split('.')[0];
                const _areaInfo = this._areaInfoByDid[_mapDid];
                if (!_areaInfo && !this._loggedMissingAreaInfo[_mapDid]) {
                  this._loggedMissingAreaInfo[_mapDid] = true;
                  this.log.debug(
                    `Room names not yet available for device ${_mapDid} - waiting for map data via getMap(). Using generic room numbers until next successful map fetch.`,
                  );
                }
                const _roomResult = getRoomDisplayName(Subkey, _areaInfo ? _areaInfo[Subkey] : null);
                let _roomName;
                if (_roomResult.type === 'custom') {
                  _roomName = _roomResult.value;
                } else if (_roomResult.type === 'predefined') {
                  const _translated = I18n.getTranslatedObject(_roomResult.nameKey);
                  if (_roomResult.indexSuffix > 0) {
                    _roomName = Object.fromEntries(
                      Object.entries(_translated).map(([lang, val]) => [lang, `${val} ${_roomResult.indexSuffix}`]),
                    );
                  } else {
                    _roomName = _translated;
                  }
                } else {
                  _roomName = _roomResult.value;
                }
                await this.extendObject(pathMap, {
                  type: 'channel',
                  common: {
                    name: _roomName,
                  },
                  // roomId = echte Raum-/Segment-ID (der cleanset-Schluessel Subkey).
                  // Wird beim Schreiben ans Geraet gebraucht; NICHT die RoomOrder (Reihenfolge)
                  // verwenden - die kollidiert mit fremden Raum-Schluesseln (Kueche Order 4 =
                  // Wohnzimmer Schluessel 4) und schrieb die Aenderung in den falschen Raum.
                  native: { roomId: Number(Subkey) },
                });
                //this.log.info(' Long subkey ' + Subvalue.length + ' / ' + Subvalue[3]);
                if (Subvalue.length == 6) {
                  if (UpdateCleanset) {
                    const did = In_path.split('.')[0];
                    const cleansetDevice = this.deviceArray.find((d) => String(d.did) === String(did));
                    const isMowerDevice = this.isMower(cleansetDevice);
                    for (let i = 0; i < Subvalue.length; i += 1) {
                      //1: DreameLevel, 2: DreameWaterVolume, 3: DreameRepeat, 4: DreameRoomNumber, 5: DreameCleaningMode, 6: Route
                      //map-req[{"piid": 2,"value": "{\"req_type\":1,\"frame_type\":I,\"force_type\":1}"}]
                      let pathMap = In_path + key + '.' + Subkey + '.RoomSettings';
                      await this.getType(JSON.stringify(Subvalue), pathMap);
                      this.setState(pathMap, JSON.stringify(Subvalue), true);
                      pathMap = In_path + key + '.' + Subkey + '.RoomOrder';
                      await this.getType(parseFloat(Subvalue[3]), pathMap);
                      this.setState(pathMap, parseFloat(Subvalue[3]), true);
                      if (!isMowerDevice) {
                        pathMap = In_path + key + '.' + Subkey + '.Level';
                        await this.setcleansetPath(pathMap, DreameLevel);
                        this.setState(pathMap, Subvalue[0], true);
                        pathMap = In_path + key + '.' + Subkey + '.CleaningMode';
                        await this.setcleansetPath(pathMap, DreameCleaningMode);
                        this.setState(pathMap, Subvalue[4], true);
                        pathMap = In_path + key + '.' + Subkey + '.WaterVolume';
                        await this.setcleansetPath(pathMap, DreameWaterVolume);
                        this.setState(pathMap, Subvalue[1], true);
                      }
                      pathMap = In_path + key + '.' + Subkey + '.Repeat';
                      await this.setcleansetPath(pathMap, DreameRepeat);
                      this.setState(pathMap, Subvalue[2], true);
                      pathMap = In_path + key + '.' + Subkey + '.Route';
                      await this.setcleansetPath(pathMap, DreameRoute);
                      this.setState(pathMap, Subvalue[5], true);
                      pathMap = In_path + key + '.' + Subkey + '.Cleaning';
                      await this.setcleansetPath(pathMap, DreameRoomClean);
                      const Cleanstates = await this.getStateAsync(pathMap);
                      if (Cleanstates == null) {
                        this.setStateAsync(pathMap, 0, true);
                      }
                    }
                  }
                }
              } else if (key === 'cover' && MAP_COVER_NUMERIC_FIELDS.has(Subkey)) {
                // Issue #141: konsistent auf number coercen, bevor Typ/Wert geschrieben
                // werden - sonst flackert common.type zwischen 'number' und 'string'.
                const coerced = Number(Subvalue);
                if (Number.isNaN(coerced)) {
                  this.log.debug(
                    `[MAP-TYPE] map.cover.${Subkey}: Wert "${Subvalue}" liess sich nicht in eine Zahl wandeln, Original-Verhalten (Issue #141)`,
                  );
                  await this.getType(Subvalue, pathMap);
                  this.setState(pathMap, JSON.stringify(Subvalue), true);
                } else {
                  await this.getType(coerced, pathMap);
                  this.setState(pathMap, coerced, true);
                }
              } else {
                await this.getType(Subvalue, pathMap);
                this.setState(pathMap, JSON.stringify(Subvalue), true);
              }
            }
          }
        }
      }
    }
  }
  async setcleansetPath(createpath, CsetS) {
    //let jsonString = `{${Object.entries(CsetS).map(([key, value]) => `"${key}":"${value}"`).join(', ')}}`;
    await this.extendObject(createpath, {
      type: 'state',
      common: {
        name: createpath,
        type: 'number',
        role: 'level',
        states: CsetS,
        write: true,
        read: true,
      },
      native: {},
    });
  }

  async getMap(device, fetchAllMaps) {
    if (isSF25(device)) return;
    try {
      // Vollbild-Abruf (force-I) dieses Forks — der Rumpf steht in lib/mapController.js,
      // damit getMap() so nah wie moeglich am Original von TA2k bleibt.
      await this._holeFrischeKarte(device);

      // --- Gespeicherte Karte (MAP_LIST/recovery) weiter laden: liefert Raumnamen/areaInfo/
      //     Segmentstruktur (in der Live-Karte NICHT enthalten) und dient als Fallback-Basis. ---
      let mapFileName;
      const mapFileNameResponse = await this.sendCommand({
        did: device.did,
        method: 'get_properties',
        params: [
          {
            piid: fetchAllMaps ? 9 : 8,
            siid: 6,
            did: device.did,
          },
        ],
      });
      if (
        mapFileNameResponse &&
        mapFileNameResponse.result &&
        mapFileNameResponse.result[0] &&
        mapFileNameResponse.result[0].value
      ) {
        try {
          const json = JSON.parse(mapFileNameResponse.result[0].value);
          mapFileName = json.object_name;
        } catch (error) {
          this.log.error('Error getting map url: ' + JSON.stringify(mapFileNameResponse));
          this.log.error(error);
        }
      }

      if (!mapFileName) {
        return;
      }

      const fileUrl = await this.getFile(mapFileName, device);

      const mapsContent = await this.requestClient({
        method: 'get',
        headers: {
          Accept: '*/*',
          'Accept-Language': 'de-de',
          Connection: 'keep-alive',
          'User-Agent': 'Dreame_Smarthome/1043 CFNetwork/1240.0.4 Darwin/20.6.0',
        },
        url: fileUrl,
      }).catch((error) => {
        this.log.error('Error getting map content: ' + JSON.stringify(error));
        this.log.error(error);
      });

      if (!mapsContent || !mapsContent.data) {
        // Issue #138: der obige catch liefert hier undefined statt zu werfen — ohne diese
        // Pruefung wuerde der folgende Zugriff auf mapsContent.data einen unbehandelten
        // TypeError auswerfen, der nur als generisches "Error updating room names" im
        // aeusseren try/catch landet.
        this.log.debug(`No map content received for ${device.did}, skipping room name update`);
        return;
      }

      if (!fetchAllMaps) {
        mapsContent.data = [{ id: mapsContent.data.curr_id, info: mapsContent.data.mapstr }];
      }
      for (const mapsInfo of mapsContent.data) {
        if (!mapsInfo || !Array.isArray(mapsInfo.info) || !mapsInfo.info.length) {
          this.log.info(`Map entry ${mapsInfo && mapsInfo.id} without info data, skipping`);
          continue;
        }
        const mapId = mapsInfo.id;
        //find first = 1
        let firstMap = mapsInfo.info[0];
        for (const map of mapsInfo.info) {
          if (map.first === 0 || map.id === 0) {
            firstMap = map;
          }
        }
        this._diagFrame('getMap-Poll', firstMap.thb || firstMap.map);
        // WICHTIG: Die gespeicherte Karte (piid 8 = evtl. uralt) wird NICHT nach mergedCloud
        // geschrieben. Sonst würde während der Reinigung (force-I scheitert) die veraltete
        // Karte die Live-Karte überschreiben. mergedCloud kommt NUR aus force-I (idle) oder
        // den P-Frames (Reinigung). Die gespeicherte Karte dient nur Raumnamen/areaInfo.
        const multiMap = decodeMultiMapData(firstMap.thb || firstMap.map, 0, device.model);
        if (multiMap && multiMap.areaInfo) {
          this._areaInfoByDid[device.did] = multiMap.areaInfo;
          this._areaInfoByMapId[device.did] = this._areaInfoByMapId[device.did] || {};
          this._areaInfoByMapId[device.did][String(multiMap.map_id)] = multiMap.areaInfo;
          await this._setCustomRoomCleaningMap(device, multiMap.map_id, multiMap.areaInfo);
        }
        //convert mapInfo bitmap to image
        if (!createCanvas) {
          this.log.debug('Canvas not available, cannot create map image');
          return;
        }
        const canvas = createCanvas(multiMap.width, multiMap.height);
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        const bitmapArray = new Uint8ClampedArray(multiMap.width * multiMap.height * 4);
        const colorPalette = [
          [0, 0, 0], // Black
          [255, 255, 255], // White
          [255, 0, 0], // Red
          [0, 200, 0], // Green
          [0, 0, 255], // Blue
          [255, 255, 0], // Yellow
          [255, 0, 255], // Magenta
          [0, 255, 255], // Cyan
          [128, 0, 0], // Maroon
          [0, 128, 0], // Dark Green
          [0, 0, 128], // Navy
          [128, 128, 0], // Olive
          [128, 0, 128], // Purple
          [0, 128, 128], // Teal
          [192, 192, 192], // Silver
          [128, 128, 128], // Gray
          [255, 192, 203], // Pink
          [255, 165, 0], // Orange
          [255, 105, 180], // Hot Pink
          [210, 105, 30], // Chocolate
          [34, 139, 34], // Forest Green
          [240, 230, 140], // Khaki
          [255, 228, 196], // Bisque
          [64, 224, 208], // Turquoise
          [221, 160, 221], // Plum
          [90, 90, 90], // Placeholder for transparency
        ];
        // Create an ImageData object
        for (let i = 0; i < multiMap.mapInfo.length; i++) {
          const colorIndex = multiMap.mapInfo[i];
          const [r, g, b] = colorPalette[colorIndex] || [0, 0, 0]; // Default to black
          let alpha = 255;
          if (colorIndex === 0) {
            alpha = 0;
          }
          bitmapArray[i * 4] = r; // Red
          bitmapArray[i * 4 + 1] = g; // Green
          bitmapArray[i * 4 + 2] = b; // Blue
          bitmapArray[i * 4 + 3] = alpha; // Alpha (fully opaque)
        }

        const imageData = new ImageData(bitmapArray, multiMap.width, multiMap.height);
        ctx.putImageData(imageData, 0, 0);

        const toPixelX = (wx) => (wx - multiMap.x) / multiMap.gridWidth;
        const toPixelY = (wy) => (wy - multiMap.y) / multiMap.gridWidth;

        // Draw virtual walls (vw.line) as red lines
        if (multiMap.vw) {
          ctx.strokeStyle = '#FF0000';
          ctx.lineWidth = 2;
          for (const key in multiMap.vw) {
            const items = multiMap.vw[key];
            if (!Array.isArray(items)) continue;
            for (const item of items) {
              if (!Array.isArray(item) || item.length < 4) continue;
              if (key === 'line' || key === 'cliff') {
                ctx.beginPath();
                ctx.moveTo(toPixelX(item[0]), toPixelY(item[1]));
                ctx.lineTo(toPixelX(item[2]), toPixelY(item[3]));
                ctx.stroke();
              } else {
                const x1 = toPixelX(Math.min(item[0], item[2]));
                const y1 = toPixelY(Math.min(item[1], item[3]));
                const x2 = toPixelX(Math.max(item[0], item[2]));
                const y2 = toPixelY(Math.max(item[1], item[3]));
                ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
              }
            }
          }
        }

        // Draw no-go zones (vws) as red dashed rectangles
        if (multiMap.vws) {
          ctx.strokeStyle = '#FF4444';
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 3]);
          for (const key in multiMap.vws) {
            const items = multiMap.vws[key];
            if (!Array.isArray(items)) continue;
            for (const item of items) {
              if (!Array.isArray(item) || item.length < 4) continue;
              const x1 = toPixelX(Math.min(item[0], item[2]));
              const y1 = toPixelY(Math.min(item[1], item[3]));
              const x2 = toPixelX(Math.max(item[0], item[2]));
              const y2 = toPixelY(Math.max(item[1], item[3]));
              ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
            }
          }
          ctx.setLineDash([]);
        }

        // Draw zone names
        if (multiMap.areaInfo) {
          const fontSize = Math.max(8, Math.min(multiMap.width, multiMap.height) * 0.03);
          ctx.font = `${fontSize}px sans-serif`;
          ctx.fillStyle = '#FFFFFF';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          for (const key in multiMap.areaInfo) {
            const area = multiMap.areaInfo[key];
            if (!area || area.centerX == null || area.centerY == null) continue;
            const label = area.areaName || 'Zone' + key;
            const px = toPixelX(area.centerX);
            const py = toPixelY(area.centerY);
            ctx.fillText(label, px, py);
          }
        }

        // Draw charger position (green)
        if (multiMap.chargerPos) {
          const cx = toPixelX(multiMap.chargerPos.x);
          const cy = toPixelY(multiMap.chargerPos.y);
          const r = Math.max(3, Math.min(multiMap.width, multiMap.height) * 0.015);
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.fillStyle = '#00FF00';
          ctx.fill();
          ctx.lineWidth = 1;
          ctx.strokeStyle = '#FFFFFF';
          ctx.stroke();
        }

        // Draw robot position (blue)
        if (multiMap.robotPos) {
          const rx = toPixelX(multiMap.robotPos.x);
          const ry = toPixelY(multiMap.robotPos.y);
          const r = Math.max(3, Math.min(multiMap.width, multiMap.height) * 0.015);
          ctx.beginPath();
          ctx.arc(rx, ry, r, 0, Math.PI * 2);
          ctx.fillStyle = '#00AAFF';
          ctx.fill();
          ctx.lineWidth = 1;
          ctx.strokeStyle = '#FFFFFF';
          ctx.stroke();
        }

        const buffer = canvas.toBuffer('image/png');
        let stateMapId = multiMap.map_id;
        if (!fetchAllMaps) {
          stateMapId = 'current';
        }
        await this.extendObject(device.did + '.map.maps', {
          type: 'channel',
          common: {
            name: 'Maps extracted from Dreame',
          },
          native: {},
        });
        const _mapNamePath = device.did + '.map.maps.' + stateMapId + '.mapName';
        const _existingMapName = await this.getStateAsync(_mapNamePath);
        const _defaultMapName = 'Map ' + stateMapId;
        const _mapDisplayName =
          _existingMapName && _existingMapName.val ? String(_existingMapName.val) : _defaultMapName;
        await this.extendObject(device.did + '.map.maps.' + stateMapId, {
          type: 'channel',
          common: {
            name: _mapDisplayName,
          },
          native: {},
        });
        await this.extendObject(_mapNamePath, {
          type: 'state',
          common: {
            name: 'Map Name',
            type: 'string',
            role: 'text',
            read: true,
            write: true,
          },
          native: {},
        });
        if (!_existingMapName || _existingMapName.val === null || _existingMapName.val === undefined) {
          await this.setState(_mapNamePath, _defaultMapName, true);
        }
        await this._syncCustomRoomCleaningMapName(device.did, multiMap.map_id, _mapDisplayName);
        delete multiMap.mapInfo;
        delete multiMap.floorMapInfo;
        delete multiMap.furniture;
        this.json2iob.parse(device.did + '.map.maps.' + stateMapId + '.info', multiMap);
        await this.extendObject(device.did + '.map.maps.' + stateMapId + '.image', {
          type: 'state',
          common: {
            name: 'Map Image ' + stateMapId,
            type: 'string',
            role: 'state',
            read: true,
            write: false,
          },
          native: {},
        });
        await this.setState(
          device.did + '.map.maps.' + stateMapId + '.image',
          'data:image/png;base64,' + buffer.toString('base64'),
          true,
        );

        // const uncompressedMap = this.uncompress(firstMap.thb || firstMap.map);
      }
    } catch (error) {
      this.log.warn('Error fetching map data: ' + error.message);
      this.log.debug(error.stack);
    }
  }

  reassembleChunks(data, prefix) {
    const totalSize = parseInt(data[`${prefix}.info`] || '0', 10);
    if (!totalSize) return '';
    let result = '';
    for (let i = 0; ; i++) {
      const key = `${prefix}.${i}`;
      if (data[key] === undefined) break;
      result += data[key];
      if (result.length >= totalSize) break;
    }
    return result.substring(0, totalSize);
  }

  async getMowerMap(device) {
    try {
      const response = await this.requestClient({
        method: 'post',
        url: `https://${this.brand.domain}/dreame-user-iot/iotuserdata/getDeviceData`,
        headers: this.getHeaders(),
        data: { did: device.did },
      });

      if (!response.data || response.data.code !== 0 || !response.data.data) {
        this.log.debug('No mower userdata: ' + JSON.stringify(response.data));
        return;
      }
      const userData = response.data.data;
      this.log.debug('Mower userData keys: ' + JSON.stringify(Object.keys(userData)));

      const basePath = device.did + '.map';
      await this.extendObject(basePath, {
        type: 'channel',
        common: { name: 'Mower Map Data' },
        native: {},
      });

      // Canvas rendering
      let parsedMapData = null;
      let parsedPathData = null;

      // MAP data
      const mapRaw = this.reassembleChunks(userData, 'MAP');
      if (mapRaw) {
        try {
          parsedMapData = JSON.parse(mapRaw);
          const mapData = parsedMapData;
          for (let slotIdx = 0; slotIdx < mapData.length; slotIdx++) {
            const entry = typeof mapData[slotIdx] === 'string' ? JSON.parse(mapData[slotIdx]) : mapData[slotIdx];
            this.log.debug('Mower MAP entry keys: ' + JSON.stringify(Object.keys(entry)));
            const slotPath = basePath + '.slot' + slotIdx;
            await this.extendObject(slotPath, {
              type: 'channel',
              common: { name: 'Map Slot ' + slotIdx },
              native: {},
            });

            if (entry.totalArea != null) {
              await this.setObjectAndState(slotPath + '.totalArea', 'Total Area', 'number', 'value', entry.totalArea);
            }
            if (entry.boundary) {
              await this.setObjectAndState(
                slotPath + '.boundary',
                'Boundary',
                'string',
                'json',
                JSON.stringify(entry.boundary),
              );
            }
            await this.setObjectAndState(slotPath + '.mapIndex', 'Map Index', 'number', 'value', entry.mapIndex);
            await this.setObjectAndState(slotPath + '.hasBack', 'Has Back', 'number', 'value', entry.hasBack);
            if (entry.md5sum) {
              await this.setObjectAndState(slotPath + '.md5sum', 'MD5 Checksum', 'string', 'value', entry.md5sum);
            }

            if (entry.mowingAreas && entry.mowingAreas.value) {
              for (const [zoneId, zone] of entry.mowingAreas.value) {
                const zonePath = slotPath + '.zone' + zoneId;
                await this.extendObject(zonePath, {
                  type: 'channel',
                  common: { name: zone.name || 'Zone ' + zoneId },
                  native: {},
                });
                await this.setObjectAndState(zonePath + '.name', 'Zone Name', 'string', 'value', zone.name || '');
                await this.setObjectAndState(zonePath + '.area', 'Area m²', 'number', 'value', zone.area || 0);
                await this.setObjectAndState(
                  zonePath + '.time',
                  'Total Mowing Time',
                  'number',
                  'value.interval',
                  zone.time || 0,
                );
                await this.setObjectAndState(
                  zonePath + '.etime',
                  'Effective Mowing Time',
                  'number',
                  'value.interval',
                  zone.etime || 0,
                );
                await this.setObjectAndState(
                  zonePath + '.path',
                  'Zone Boundary Polygon',
                  'string',
                  'json',
                  JSON.stringify(zone.path),
                );
              }
            }

            if (entry.contours && entry.contours.value) {
              for (const [contourId, contour] of entry.contours.value) {
                const cId = Array.isArray(contourId) ? contourId.join('_') : contourId;
                const contourPath = slotPath + '.contour' + cId;
                await this.extendObject(contourPath, {
                  type: 'channel',
                  common: { name: 'Contour ' + cId },
                  native: {},
                });
                await this.setObjectAndState(contourPath + '.type', 'Contour Type', 'number', 'value', contour.type);
                await this.setObjectAndState(
                  contourPath + '.path',
                  'Contour Polygon',
                  'string',
                  'json',
                  JSON.stringify(contour.path),
                );
              }
            }

            if (entry.forbiddenAreas && entry.forbiddenAreas.value.length > 0) {
              await this.setObjectAndState(
                slotPath + '.forbiddenAreas',
                'Forbidden Areas',
                'string',
                'json',
                JSON.stringify(entry.forbiddenAreas.value),
              );
            }
            if (entry.obstacles && entry.obstacles.value.length > 0) {
              await this.setObjectAndState(
                slotPath + '.obstacles',
                'Obstacles',
                'string',
                'json',
                JSON.stringify(entry.obstacles.value),
              );
            }
            if (entry.paths) {
              this.log.debug('Mower paths: ' + JSON.stringify(entry.paths));
              await this.setObjectAndState(slotPath + '.paths', 'Paths', 'string', 'json', JSON.stringify(entry.paths));
            }
            if (entry.cleanPoints) {
              this.log.debug('Mower cleanPoints: ' + JSON.stringify(entry.cleanPoints));
              await this.setObjectAndState(
                slotPath + '.cleanPoints',
                'Clean Points',
                'string',
                'json',
                JSON.stringify(entry.cleanPoints),
              );
            }
            if (entry.cruisePoints) {
              this.log.debug('Mower cruisePoints: ' + JSON.stringify(entry.cruisePoints));
              await this.setObjectAndState(
                slotPath + '.cruisePoints',
                'Cruise Points',
                'string',
                'json',
                JSON.stringify(entry.cruisePoints),
              );
            }
            if (entry.spotAreas) {
              this.log.debug('Mower spotAreas: ' + JSON.stringify(entry.spotAreas));
            }
          }
        } catch (e) {
          this.log.warn('Error parsing mower MAP data: ' + e.message);
        }
      }

      // M_PATH data
      const pathRaw = this.reassembleChunks(userData, 'M_PATH');
      if (pathRaw) {
        try {
          parsedPathData = JSON.parse(pathRaw);
          const pathData = parsedPathData;
          let segments = 0;
          let points = 0;
          for (const entry of pathData) {
            if (entry === null) continue;
            if (entry[0] === 32767 && entry[1] === -32768) {
              segments++;
              continue;
            }
            points++;
          }
          await this.setObjectAndState(basePath + '.mowingPath', 'Mowing Path Coordinates', 'string', 'json', pathRaw);
          await this.setObjectAndState(basePath + '.pathSegments', 'Path Segments', 'number', 'value', segments + 1);
          await this.setObjectAndState(basePath + '.pathPoints', 'Path Points', 'number', 'value', points);
        } catch (e) {
          this.log.warn('Error parsing mower M_PATH data: ' + e.message);
        }
      }

      // SETTINGS data (chunked like MAP/M_PATH)
      const settingsRaw = this.reassembleChunks(userData, 'SETTINGS');
      if (settingsRaw) {
        try {
          const settings = JSON.parse(settingsRaw);
          const settingsPath = basePath + '.settings';
          await this.extendObject(settingsPath, {
            type: 'channel',
            common: { name: 'Mower Settings' },
            native: {},
          });
          await this.setObjectAndState(settingsPath + '.raw', 'Raw Settings', 'string', 'json', settingsRaw);
          if (settings[0] && settings[0].settings) {
            for (const [zoneId, s] of Object.entries(settings[0].settings)) {
              const zPath = settingsPath + '.zone' + zoneId;
              await this.extendObject(zPath, {
                type: 'channel',
                common: { name: 'Zone ' + zoneId + ' Settings' },
                native: {},
              });
              await this.setObjectAndState(
                zPath + '.mowingHeight',
                'Mowing Height',
                'number',
                'value',
                s.mowingHeight || 0,
              );
              await this.setObjectAndState(
                zPath + '.edgeMowingWalkMode',
                'Edge Mowing Walk Mode',
                'number',
                'value',
                s.edgeMowingWalkMode || 0,
              );
              await this.setObjectAndState(
                zPath + '.edgeMowingAuto',
                'Auto Edge Mowing',
                'number',
                'value',
                s.edgeMowingAuto || 0,
              );
              await this.setObjectAndState(
                zPath + '.cutterPosition',
                'Cutter Position',
                'number',
                'value',
                s.cutterPosition || 0,
              );
              await this.setObjectAndState(
                zPath + '.obstacleAvoidanceEnabled',
                'Obstacle Avoidance',
                'number',
                'value',
                s.obstacleAvoidanceEnabled || 0,
              );
              await this.setObjectAndState(
                zPath + '.mowingDirection',
                'Mowing Direction',
                'number',
                'value',
                s.mowingDirection || 0,
              );
            }
          }
        } catch (e) {
          this.log.warn('Error parsing mower SETTINGS: ' + e.message);
        }
      }

      // SCHEDULE data (chunked like MAP/M_PATH)
      const scheduleRaw = this.reassembleChunks(userData, 'SCHEDULE');
      if (scheduleRaw) {
        await this.setObjectAndState(basePath + '.schedule', 'Mowing Schedule', 'string', 'json', scheduleRaw);
      }

      // Canvas rendering
      if (parsedMapData) {
        const robotPos = this.mowerRobotPos && this.mowerRobotPos[String(device.did)];
        const dockPos = this.mowerDockPos && this.mowerDockPos[String(device.did)];
        await this.renderMowerMap(device, parsedMapData, parsedPathData, robotPos, dockPos);
      }

      this.log.debug('Mower map data updated for ' + device.did);
    } catch (error) {
      this.log.warn('Error fetching mower map data: ' + error.message);
      this.log.debug(error.stack);
    }
  }

  async setObjectAndState(id, name, type, role, value) {
    await this.extendObject(id, {
      type: 'state',
      common: { name: name, type: type, role: role, read: true, write: false },
      native: {},
    });
    await this.setState(id, value, true);
  }

  async renderMowerMap(device, mapData, pathData, robotPos, dockPos) {
    if (!createCanvas) {
      this.log.debug('Canvas not available, cannot render mower map');
      return;
    }
    try {
      const entry = typeof mapData[0] === 'string' ? JSON.parse(mapData[0]) : mapData[0];
      if (!entry || !entry.boundary) return;

      const b = entry.boundary;
      const mapW = b.x2 - b.x1;
      const mapH = b.y2 - b.y1;
      if (mapW <= 0 || mapH <= 0) return;

      const maxPx = 800;
      const scale = Math.min(maxPx / mapW, maxPx / mapH);
      const cW = Math.ceil(mapW * scale);
      const cH = Math.ceil(mapH * scale);

      const canvas = createCanvas(cW, cH);
      const ctx = canvas.getContext('2d');

      const toX = (x) => (x - b.x1) * scale;
      const toY = (y) => (b.y2 - y) * scale;

      // Background
      ctx.fillStyle = '#1a3a1a';
      ctx.fillRect(0, 0, cW, cH);

      // Mowing zones (filled)
      if (entry.mowingAreas && entry.mowingAreas.value) {
        const zoneColors = [
          'rgba(76, 175, 80, 0.4)',
          'rgba(33, 150, 243, 0.4)',
          'rgba(255, 193, 7, 0.4)',
          'rgba(156, 39, 176, 0.4)',
        ];
        for (let zi = 0; zi < entry.mowingAreas.value.length; zi++) {
          const zone = entry.mowingAreas.value[zi][1];
          if (!zone.path || zone.path.length < 3) continue;
          ctx.beginPath();
          ctx.moveTo(toX(zone.path[0].x), toY(zone.path[0].y));
          for (let i = 1; i < zone.path.length; i++) {
            ctx.lineTo(toX(zone.path[i].x), toY(zone.path[i].y));
          }
          ctx.closePath();
          ctx.fillStyle = zoneColors[zi % zoneColors.length];
          ctx.fill();
          ctx.strokeStyle = '#4CAF50';
          ctx.lineWidth = 2;
          ctx.stroke();
        }
      }

      // Forbidden areas (red)
      if (entry.forbiddenAreas && entry.forbiddenAreas.value.length > 0) {
        for (const [, area] of entry.forbiddenAreas.value) {
          if (!area.path || area.path.length < 3) continue;
          ctx.beginPath();
          ctx.moveTo(toX(area.path[0].x), toY(area.path[0].y));
          for (let i = 1; i < area.path.length; i++) {
            ctx.lineTo(toX(area.path[i].x), toY(area.path[i].y));
          }
          ctx.closePath();
          ctx.fillStyle = 'rgba(244, 67, 54, 0.5)';
          ctx.fill();
          ctx.strokeStyle = '#F44336';
          ctx.lineWidth = 2;
          ctx.stroke();
        }
      }

      // Contours (outline)
      if (entry.contours && entry.contours.value) {
        for (const [, contour] of entry.contours.value) {
          if (!contour.path || contour.path.length < 3) continue;
          ctx.beginPath();
          ctx.moveTo(toX(contour.path[0].x), toY(contour.path[0].y));
          for (let i = 1; i < contour.path.length; i++) {
            ctx.lineTo(toX(contour.path[i].x), toY(contour.path[i].y));
          }
          ctx.closePath();
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }

      // Mowing path (M_PATH coordinates are ~10x smaller than MAP coordinates)
      if (pathData && pathData.length > 0) {
        ctx.strokeStyle = 'rgba(255, 235, 59, 0.6)';
        ctx.lineWidth = 0.8;
        let penDown = false;
        for (const pt of pathData) {
          if (pt === null) {
            penDown = false;
            continue;
          }
          const [px, py] = pt;
          if (px === 32767 && py === -32768) {
            if (penDown) ctx.stroke();
            penDown = false;
            continue;
          }
          const cx = toX(px * 10);
          const cy = toY(py * 10);
          if (!penDown) {
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            penDown = true;
          } else {
            ctx.lineTo(cx, cy);
          }
        }
        if (penDown) ctx.stroke();
      }

      // Obstacles (red circles)
      if (entry.obstacles && entry.obstacles.value.length > 0) {
        ctx.fillStyle = '#FF5722';
        for (const [, obs] of entry.obstacles.value) {
          if (obs.x != null && obs.y != null) {
            ctx.beginPath();
            ctx.arc(toX(obs.x), toY(obs.y), 4, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // Zone labels
      if (entry.mowingAreas && entry.mowingAreas.value) {
        ctx.fillStyle = '#FFFFFF';
        ctx.font = '14px sans-serif';
        ctx.textAlign = 'center';
        for (const [, zone] of entry.mowingAreas.value) {
          if (!zone.name || !zone.path || zone.path.length === 0) continue;
          let cx = 0,
            cy = 0;
          for (const p of zone.path) {
            cx += p.x;
            cy += p.y;
          }
          cx /= zone.path.length;
          cy /= zone.path.length;
          ctx.fillText(zone.name, toX(cx), toY(cy));
        }
      }

      // Robot position from MQTT (siid:1 piid:4) or fallback to last M_PATH point
      let robotDrawn = false;
      if (robotPos && robotPos.x != null && robotPos.y != null) {
        const rx = toX(robotPos.x);
        const ry = toY(robotPos.y);
        ctx.beginPath();
        ctx.arc(rx, ry, 6, 0, Math.PI * 2);
        ctx.fillStyle = '#00AAFF';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#FFFFFF';
        ctx.stroke();
        robotDrawn = true;
      }
      if (!robotDrawn && pathData && pathData.length > 0) {
        let lastPt = null;
        for (let i = pathData.length - 1; i >= 0; i--) {
          const pt = pathData[i];
          if (pt && pt[0] !== 32767 && pt[1] !== -32768) {
            lastPt = pt;
            break;
          }
        }
        if (lastPt) {
          const rx = toX(lastPt[0] * 10);
          const ry = toY(lastPt[1] * 10);
          ctx.beginPath();
          ctx.arc(rx, ry, 6, 0, Math.PI * 2);
          ctx.fillStyle = '#00AAFF';
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = '#FFFFFF';
          ctx.stroke();
        }
      }

      // Charge station / dock position (green)
      if (dockPos && dockPos.x != null && dockPos.y != null) {
        const cpx = toX(dockPos.x);
        const cpy = toY(dockPos.y);
        ctx.beginPath();
        ctx.arc(cpx, cpy, 6, 0, Math.PI * 2);
        ctx.fillStyle = '#00FF00';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#FFFFFF';
        ctx.stroke();
      }

      const buffer = canvas.toBuffer('image/png');
      const basePath = device.did + '.map';
      await this.extendObject(basePath + '.mapImage', {
        type: 'state',
        common: { name: 'Mower Map Image', type: 'string', role: 'state', read: true, write: false },
        native: {},
      });
      await this.setState(basePath + '.mapImage', 'data:image/png;base64,' + buffer.toString('base64'), true);
      this.log.debug('Mower map image rendered: ' + cW + 'x' + cH + 'px');
    } catch (e) {
      this.log.warn('Error rendering mower map: ' + e.message);
    }
  }

  async fetchWifiMap(device) {
    try {
      const objResult = await this.sendMowerCommand(device, { m: 'g', t: 'OBJ', d: { type: 'wifimap' } });
      if (!objResult || !objResult.d || !objResult.d.name) {
        this.log.warn('No WiFi map object name received: ' + JSON.stringify(objResult));
        return;
      }
      const objectName = objResult.d.name['0'] || objResult.d.name[0] || Object.values(objResult.d.name)[0];
      if (!objectName) {
        this.log.warn('WiFi map object name empty');
        return;
      }
      this.log.info('WiFi map object: ' + objectName);

      const downloadUrl = await this.getFile(objectName, device);
      if (!downloadUrl) {
        this.log.warn('No WiFi map download URL');
        return;
      }
      this.log.debug('WiFi map download URL: ' + downloadUrl);

      const response = await this.requestClient({ method: 'get', url: downloadUrl });
      const wifiData = typeof response.data === 'string' ? JSON.parse(response.data) : response.data;
      this.log.info(
        'WiFi map data: ' +
          wifiData.width +
          'x' +
          wifiData.height +
          ', ' +
          (wifiData.data ? wifiData.data.length : 0) +
          ' pixels',
      );

      await this.renderWifiHeatmap(device, wifiData);
    } catch (e) {
      this.log.warn('Error fetching WiFi map: ' + e.message);
      this.log.debug(e.stack);
    }
  }

  async renderWifiHeatmap(device, wifiData) {
    try {
      if (!createCanvas) {
        this.log.warn('canvas not available, cannot render WiFi heatmap');
        return;
      }
      const { height, width, data } = wifiData;
      if (!data || !width || !height) {
        this.log.warn('WiFi map data incomplete');
        return;
      }

      const colors = ['#EEEEEE', '#E1F9E1', '#BDF1BD', '#9AE89A', '#5BD05B', '#46B946'];
      const scale = Math.max(1, Math.min(4, Math.ceil(800 / Math.max(width, height))));
      const canvas = createCanvas(width * scale, height * scale);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#1a3a1a';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const val = data[y * width + x];
          if (val === undefined || val === 0) continue;
          if (val === 1) {
            ctx.fillStyle = '#A0A0A0';
          } else {
            const v = val + 100;
            if (v > 80) ctx.fillStyle = colors[5];
            else if (v > 60) ctx.fillStyle = colors[4];
            else if (v > 40) ctx.fillStyle = colors[3];
            else if (v > 20) ctx.fillStyle = colors[2];
            else if (v > 0) ctx.fillStyle = colors[1];
            else ctx.fillStyle = colors[0];
          }
          ctx.fillRect(x * scale, y * scale, scale, scale);
        }
      }

      const buffer = canvas.toBuffer('image/png');
      const basePath = device.did + '.map';
      await this.extendObject(basePath + '.wifiMapImage', {
        type: 'state',
        common: { name: 'WiFi Heatmap Image', type: 'string', role: 'state', read: true, write: false },
        native: {},
      });
      await this.setState(basePath + '.wifiMapImage', 'data:image/png;base64,' + buffer.toString('base64'), true);
      this.log.info('WiFi heatmap rendered: ' + width + 'x' + height + ' (scale ' + scale + ')');
    } catch (e) {
      this.log.warn('Error rendering WiFi heatmap: ' + e.message);
    }
  }

  async getFile(url, device) {
    return await this.requestClient({
      method: 'post',
      url: `https://${this.brand.domain}/dreame-user-iot/iotfile/getDownloadUrl`,
      headers: this.getHeaders(),
      data: {
        did: device.did,
        model: device.model,
        filename: url,
        region: 'eu',
      },
    })
      .then((res) => {
        if (res && res.data) {
          if (res.data.code !== 0) {
            this.log.error('Error getting file: ' + JSON.stringify(res));
            return;
          }
          return res.data.data;
        }
      })
      .catch((error) => {
        this.log.error('Error getting file: ' + JSON.stringify(error));
        this.log.error(error);
      });
  }

  async sendCommand(data) {
    const requestId = Math.floor(Math.random() * 9000) + 1000;
    const dataToSend = {
      did: data.did,
      id: requestId,
      data: {
        did: data.did,
        id: requestId,
        method: data.method,
        params: data.params,
        from: 'XXXXXX',
      },
    };
    return await this.requestClient({
      method: 'post',
      url: `https://${this.brand.domain}/dreame-iot-com-${this.brand.iotComPrefix}/device/sendCommand`,
      headers: this.getHeaders(),
      data: dataToSend,
    })
      .then((res) => {
        this.log.debug('Command response: ' + JSON.stringify(res.data));

        if (res.data.code !== 0) {
          if (res.data.code === 80001) {
            // Same offline signal as in the property poll. Feeding it in here as
            // well means a device that goes quiet between two poll cycles is
            // noticed as soon as the user tries to control it.
            const timedOutDevice = this.deviceArray.find((d) => String(d.did) === String(data.did));
            timedOutDevice && this._updateReachability(timedOutDevice, false).catch(() => undefined);
            this.log.debug('Command timeout: ' + JSON.stringify(res.data));
          } else {
            this.log.warn('Command failed: ' + JSON.stringify(res.data));
          }
          return {};
        }
        if (!res.data.data) {
          this.log.warn('No response data');
          return {};
        }

        return res.data.data;
      })
      .catch(() => {
        // Error already logged by axios-retry onMaxRetryTimesExceeded
        return {};
      });
  }

  async sendMowerCommand(device, payload) {
    const result = await this.sendCommand({
      did: device.did,
      method: 'action',
      params: {
        did: device.did,
        siid: 2,
        aiid: 50,
        in: [payload],
      },
    });
    if (result && result.result && result.result.out) {
      return result.result.out[0];
    }
    return result;
  }

  // Plugin: loadSettingData() calls getCFG() (L183167-183191), parses result.d into individual settings
  async loadMowerSettings(device) {
    try {
      const result = await this.sendMowerCommand(device, { m: 'g', t: 'CFG' });
      if (!result || !result.d) {
        this.log.debug('getCFG returned no data for ' + device.model);
        return;
      }
      const cfg = result.d;
      const did = device.did;
      // Plugin: if WRP has only 2 elements, append sensitivity=0 (L183179-183180)
      if (Array.isArray(cfg.WRP) && cfg.WRP.length === 2) {
        cfg.WRP.push(0);
      }
      const mapping = {
        WRP: 'rain-protection',
        FDP: 'frost-protection',
        LOW: 'low-speed',
        DND: 'dnd-settings',
        CLS: 'child-lock-cfg',
        BAT: 'battery-config',
        VOL: 'volume',
        LIT: 'headlight',
        AOP: 'ai-obstacle-cfg',
        REC: 'camera-config',
        STUN: 'anti-theft',
        ATA: 'auto-task-adj',
        PATH: 'path-display',
        WRF: 'weather-ref',
        PROT: 'grass-protection',
      };
      for (const [key, stateId] of Object.entries(mapping)) {
        if (cfg[key] !== undefined) {
          const val = typeof cfg[key] === 'object' ? JSON.stringify(cfg[key]) : cfg[key];
          this.setState(`${did}.status.${stateId}`, val, true);
        }
      }
      // CMS: [blade_min, brush_min, robot_min] → individual states with hours + health %
      if (Array.isArray(cfg.CMS)) {
        const maxMinutes = [6000, 30000, 3600];
        const ids = ['blade', 'brush', 'robot-maintenance'];
        for (let i = 0; i < ids.length && i < cfg.CMS.length; i++) {
          const minutes = cfg.CMS[i];
          const hours = Math.round((minutes / 60) * 10) / 10;
          const health = Math.max(0, Math.round((1 - minutes / maxMinutes[i]) * 100));
          this.setState(`${did}.status.${ids[i]}-hours`, hours, true);
          this.setState(`${did}.status.${ids[i]}-health`, health, true);
        }
      }
      // PRE: [zone, mode, height_mm, obstacle_mm, coverage%, direction_change, adaptive, ?, edge_detection, auto_edge]
      if (Array.isArray(cfg.PRE) && cfg.PRE.length >= 10) {
        this.setState(`${did}.status.cutting-height`, cfg.PRE[2], true);
        this.setState(`${did}.status.obstacle-distance-cfg`, cfg.PRE[3], true);
        this.setState(`${did}.status.mow-mode`, cfg.PRE[1], true);
        this.setState(`${did}.status.direction-change`, cfg.PRE[5], true);
        this.setState(`${did}.status.edge-mowing`, cfg.PRE[9], true);
        this.setState(`${did}.status.edge-detection`, cfg.PRE[8], true);
      }
      this.log.debug(
        `Loaded ${Object.keys(mapping).filter((k) => cfg[k] !== undefined).length} settings for ${device.model}`,
      );
    } catch (error) {
      this.log.warn(`Failed to load mower settings: ${error.message}`);
    }
  }

  parseAutoSwitch(did, value) {
    try {
      const settings = typeof value === 'string' ? JSON.parse(value) : value;
      const dict = {};
      if (Array.isArray(settings)) {
        for (const s of settings) dict[s.k] = s.v;
      } else if (settings && settings.k) {
        dict[settings.k] = settings.v;
      }
      const mapping = {
        LessColl: 'collision-avoidance',
        FillinLight: 'fill-light',
        SmartHost: 'clean-genius',
        CleanRoute: 'cleaning-route',
        MeticulousTwist: 'wider-corner',
        MaterialDirectionClean: 'floor-direction',
        PetPartClean: 'pet-focused',
        SmartCharge: 'auto-charging',
      };
      for (const [key, stateId] of Object.entries(mapping)) {
        if (dict[key] !== undefined) {
          this.setState(`${did}.status.${stateId}`, Number(dict[key]), true);
        }
      }
    } catch (e) {
      this.log.debug(`parseAutoSwitch error: ${e.message}`);
    }
  }

  parseVacuumAutoSwitch(did, value) {
    try {
      const settings = typeof value === 'string' ? JSON.parse(value) : value;
      const dict = {};
      if (Array.isArray(settings)) {
        for (const s of settings) dict[s.k] = s.v;
      } else if (settings && settings.k) {
        dict[settings.k] = settings.v;
      }
      const mapping = {
        AutoDry: 'auto-drying',
        LessColl: 'collision-avoidance',
        FillinLight: 'fill-light',
        StainIdentify: 'stain-avoidance',
        CleanType: 'mopping-type',
        SmartHost: 'clean-genius',
        CleanRoute: 'cleaning-route',
        MeticulousTwist: 'wider-corner',
        MaterialDirectionClean: 'floor-direction',
        PetPartClean: 'pet-focused',
        SmartAutoMop: 'auto-recleaning',
        SmartAutoWash: 'auto-rewashing',
        SuctionMax: 'max-suction',
        SmartDrying: 'smart-drying',
        HotWash: 'hot-washing',
        UVLight: 'uv-sterilization',
        MopEffectSwitch: 'custom-mopping-mode',
        BackWashType: 'self-clean-frequency',
        CarpetFineClean: 'intensive-carpet',
        LacuneMopScalable: 'gap-cleaning-extension',
        MopScalable2: 'mopping-under-furniture',
        SuperWash: 'ultra-clean-mode',
        MopExtrSwitch: 'mop-extend',
        ExtrFreq: 'mop-extend-frequency',
        SmartCharge: 'smart-charging',
      };
      for (const [key, stateId] of Object.entries(mapping)) {
        if (dict[key] !== undefined) {
          this.setState(`${did}.status.${stateId}`, Number(dict[key]), true);
        }
      }
    } catch (e) {
      this.log.debug(`parseVacuumAutoSwitch error: ${e.message}`);
    }
  }

  async parseShortcuts(did, value) {
    try {
      const shortcuts = typeof value === 'string' ? JSON.parse(value) : value;
      if (!Array.isArray(shortcuts)) return;
      // Cleanup verwaister Kanaele: Shortcuts, die im neuen Payload nicht mehr
      // vorkommen (z.B. in der App geloescht), aus dem Objektbaum entfernen.
      // Laeuft nur bei einem gueltigen Array (siehe Check oben), damit ein
      // kaputter/leerer Push nicht versehentlich alle Kanaele loescht.
      const currentIds = new Set(shortcuts.map((sc) => String(sc.id)));
      const existingNameStates = await this.getStatesAsync(`${did}.shortcuts.*.name`);
      for (const fullId of Object.keys(existingNameStates || {})) {
        const idParts = fullId.split('.');
        const scId = idParts[idParts.length - 2];
        if (!currentIds.has(scId)) {
          const orphanPath = `${did}.shortcuts.${scId}`;
          await this.delObjectAsync(orphanPath, { recursive: true });
          this.log.info(`Shortcut ${scId} nicht mehr vorhanden, Kanal ${orphanPath} entfernt`);
        }
      }
      for (const sc of shortcuts) {
        const name = Buffer.from(sc.name, 'base64').toString('utf-8');
        const running = sc.state === '0' || sc.state === '1';
        const path = `${did}.shortcuts.${sc.id}`;
        this.extendObject(path, { type: 'channel', common: { name: name }, native: {} });
        this.extendObject(path + '.name', {
          type: 'state',
          common: { name: 'Shortcut Name', type: 'string', role: 'text', read: true, write: false },
          native: {},
        });
        this.setState(path + '.name', name, true);
        this.extendObject(path + '.running', {
          type: 'state',
          common: { name: 'Running', type: 'boolean', role: 'indicator', read: true, write: false },
          native: {},
        });
        this.setState(path + '.running', running, true);
        this.extendObject(path + '.start', {
          type: 'state',
          common: { name: `Start "${name}"`, type: 'boolean', role: 'button', read: false, write: true },
          native: { shortcutId: sc.id, did: did },
        });
      }
    } catch (e) {
      this.log.debug(`parseShortcuts error: ${e.message}`);
    }
  }

  // Loest einen Termin-Raum (segmentId aus decodeRoomsWord) zu einem Anzeigenamen auf.
  // Gleiche Drei-Fall-Logik wie _setCustomRoomCleaningMap (main.js:2957-2972), aber
  // mit I18n.translate() statt getTranslatedObject() - hier wird ein einzelner String
  // fuer die aktuelle Adapter-Sprache gebraucht (JSON-Datenfeld), kein common.name.
  _resolveRoomName(did, segmentId) {
    const areaEntry = this._areaInfoByDid[did]?.[String(segmentId)];
    const roomResult = getRoomDisplayName(String(segmentId), areaEntry);
    if (roomResult.type === 'custom') {
      return roomResult.value;
    } else if (roomResult.type === 'predefined') {
      const translated = I18n.translate(roomResult.nameKey);
      return roomResult.indexSuffix > 0 ? `${translated} ${roomResult.indexSuffix}` : translated;
    }
    return roomResult.value;
  }

  // Uebersetzt einen Termin-Enum-Slug (z.B. "vacuum-mop") ueber die uebergebene
  // Slug->i18n-Key-Map in die aktuelle Adapter-Sprache. null (unbekannter Rohwert
  // aus decodeRoomsWord/decodeAllRoomsWord) und unbekannte Slugs werden unveraendert
  // durchgereicht statt zu crashen.
  _translateScheduleEnum(keyMap, slug) {
    if (slug === null || slug === undefined) return slug;
    const key = keyMap[slug];
    return key ? I18n.translate(key) : slug;
  }

  async parseSchedule(did, value) {
    try {
      const termine = parseScheduleBlob(value);
      // Cleanup verwaister Kanaele: Termine, die im neuen Payload nicht mehr
      // vorkommen (z.B. in der App geloescht), aus dem Objektbaum entfernen.
      // Bei leerem Payload ist currentIds leer -> alle bestehenden Termin-Kanaele
      // werden entfernt, der _backup-State bleibt davon unberuehrt (eigener Pfad).
      const currentIds = new Set(termine.map((t) => String(t.id)));
      const existingRawStates = await this.getStatesAsync(`${did}.schedule.*.raw`);
      for (const fullId of Object.keys(existingRawStates || {})) {
        const idParts = fullId.split('.');
        const scheduleId = idParts[idParts.length - 2];
        if (!currentIds.has(scheduleId)) {
          const orphanPath = `${did}.schedule.${scheduleId}`;
          await this.delObjectAsync(orphanPath, { recursive: true });
          this.log.info(`Termin ${scheduleId} nicht mehr vorhanden, Kanal ${orphanPath} entfernt`);
        }
      }
      this.extendObject(`${did}.schedule._backup`, {
        type: 'state',
        common: { name: 'Letzter Termine-Blob (Rollback)', type: 'string', role: 'json', read: true, write: false },
        native: {},
      });
      for (const termin of termine) {
        const path = `${did}.schedule.${termin.id}`;
        const displayName = `${termin.time} - ${termin.weekdays || 'nie'}`;
        this.extendObject(path, { type: 'channel', common: { name: displayName }, native: {} });
        this.extendObject(`${path}.enabled`, {
          type: 'state',
          common: { name: 'Aktiv', type: 'boolean', role: 'switch', read: true, write: true },
          native: {},
        });
        this.setState(`${path}.enabled`, termin.enabled, true);
        this.extendObject(`${path}.time`, {
          type: 'state',
          common: { name: 'Uhrzeit', type: 'string', role: 'text', read: true, write: false },
          native: {},
        });
        this.setState(`${path}.time`, termin.time, true);
        this.extendObject(`${path}.weekdays`, {
          type: 'state',
          common: { name: 'Wochentage', type: 'string', role: 'text', read: true, write: false },
          native: {},
        });
        this.setState(`${path}.weekdays`, termin.weekdays, true);
        this.extendObject(`${path}.type`, {
          type: 'state',
          common: { name: 'Termin-Typ', type: 'string', role: 'text', read: true, write: false },
          native: {},
        });
        this.setState(`${path}.type`, this._translateScheduleEnum(SCHEDULE_TYPE_KEYS, termin.type), true);
        this.extendObject(`${path}.raw`, {
          type: 'state',
          common: { name: 'Raw-Segment (Debug)', type: 'string', role: 'text', read: true, write: false },
          native: {},
        });
        this.setState(`${path}.raw`, termin.raw, true);

        if (termin.type === 'shortcut') {
          this.extendObject(`${path}.shortcutId`, {
            type: 'state',
            common: { name: 'Shortcut-ID', type: 'number', role: 'value', read: true, write: false },
            native: {},
          });
          this.setState(`${path}.shortcutId`, termin.shortcutId, true);
          const shortcutObj = await this.getObjectAsync(`${did}.shortcuts.${termin.shortcutId}`);
          this.extendObject(`${path}.orphan`, {
            type: 'state',
            common: { name: 'Shortcut fehlt (verwaist)', type: 'boolean', role: 'indicator', read: true, write: false },
            native: {},
          });
          this.setState(`${path}.orphan`, !shortcutObj, true);
        } else if (termin.type === 'rooms') {
          this.extendObject(`${path}.rooms`, {
            type: 'state',
            common: { name: 'Raeume', type: 'string', role: 'json', read: true, write: false },
            native: {},
          });
          const roomsWithNames = termin.rooms.map((room) => ({
            ...room,
            mode: this._translateScheduleEnum(SCHEDULE_MODE_KEYS, room.mode),
            suction: this._translateScheduleEnum(SCHEDULE_SUCTION_KEYS, room.suction),
            roomName: this._resolveRoomName(did, room.segmentId),
          }));
          this.setState(`${path}.rooms`, JSON.stringify(roomsWithNames), true);
        } else if (termin.type === 'all_rooms') {
          this.extendObject(`${path}.parameters`, {
            type: 'state',
            common: { name: 'Parameter', type: 'string', role: 'json', read: true, write: false },
            native: {},
          });
          const translatedParameters = {
            ...termin.parameters,
            mode: this._translateScheduleEnum(SCHEDULE_MODE_KEYS, termin.parameters.mode),
            suction: this._translateScheduleEnum(SCHEDULE_SUCTION_KEYS, termin.parameters.suction),
            route: this._translateScheduleEnum(SCHEDULE_ROUTE_KEYS, termin.parameters.route),
          };
          this.setState(`${path}.parameters`, JSON.stringify(translatedParameters), true);
        }
      }
    } catch (e) {
      this.log.debug(`parseSchedule error: ${e.message}`);
    }
  }

  async loadMowerHistory(device) {
    try {
      const now = Math.floor(Date.now() / 1000);
      const thirtyDaysAgo = now - 30 * 24 * 60 * 60;
      const response = await this.requestClient({
        method: 'post',
        url: `https://${this.brand.domain}/dreame-user-iot/iotstatus/history`,
        headers: this.getHeaders(),
        data: {
          did: String(device.did),
          siid: '4',
          key: '4.1',
          eiid: '1',
          limit: 20,
          region: 'eu',
          uid: String(this.session.uid),
          time_start: thirtyDaysAgo,
          time_end: now,
          from: thirtyDaysAgo,
          type: 3,
        },
      });
      if (!response.data || response.data.code !== 0) {
        this.log.debug('No mower history: ' + JSON.stringify(response.data));
        return;
      }
      const records = response.data.data;
      if (!Array.isArray(records) || records.length === 0) {
        this.log.debug('Empty mower history');
        return;
      }
      const did = device.did;
      const basePath = `${did}.history`;
      await this.extendObject(basePath, { type: 'channel', common: { name: 'Mowing History' }, native: {} });

      const historyList = [];
      for (const record of records) {
        const props = {};
        if (Array.isArray(record.value)) {
          for (const p of record.value) {
            props[`${p.siid}-${p.piid}`] = p.value;
          }
        }
        const entry = {
          date: props['4-8']
            ? new Date(props['4-8'] * 1000).toISOString()
            : record.updateTime
              ? new Date(record.updateTime * 1000).toISOString()
              : null,
          duration: props['4-2'] || 0,
          area: props['4-3'] || 0,
          status: props['4-1'] || 0,
          completed: props['4-13'] === 1,
        };
        historyList.push(entry);
      }

      const statesDef = [
        { id: 'last-mow-date', name: 'Last Mow Date', type: 'string', role: 'date' },
        { id: 'last-mow-duration', name: 'Last Mow Duration', type: 'number', role: 'value', unit: 'min' },
        { id: 'last-mow-area', name: 'Last Mow Area', type: 'number', role: 'value', unit: 'm²' },
        { id: 'last-mow-completed', name: 'Last Mow Completed', type: 'boolean', role: 'indicator' },
        { id: 'history-json', name: 'History (JSON)', type: 'string', role: 'json' },
      ];
      for (const s of statesDef) {
        await this.extendObject(`${basePath}.${s.id}`, {
          type: 'state',
          common: { name: s.name, type: s.type, role: s.role, unit: s.unit, read: true, write: false },
          native: {},
        });
      }

      if (historyList.length > 0) {
        const last = historyList[0];
        this.setState(`${basePath}.last-mow-date`, last.date || '', true);
        this.setState(`${basePath}.last-mow-duration`, last.duration, true);
        this.setState(`${basePath}.last-mow-area`, last.area, true);
        this.setState(`${basePath}.last-mow-completed`, last.completed, true);
      }
      this.setState(`${basePath}.history-json`, JSON.stringify(historyList), true);
      this.log.debug(`Loaded ${historyList.length} history records for ${device.model}`);
    } catch (error) {
      this.log.info(`Failed to load mower history: ${error.message}`);
    }
  }

  async fetch3DMapUrl(device) {
    try {
      const result = await this.sendMowerCommand(device, { m: 'g', t: 'OBJ', d: { type: '3dmap' } });
      if (!result || !result.d || !result.d.name) {
        this.log.info('No 3D map available for ' + device.model);
        return;
      }
      const filename = result.d.name[0] || Object.values(result.d.name)[0];
      if (!filename) {
        this.log.info('No 3D map filename found');
        return;
      }
      this.log.info('3D map object: ' + filename);
      const downloadUrl = await this.getFile(filename, device);
      if (downloadUrl) {
        await this.setState(device.did + '.status.3dmap-url', downloadUrl, true);
        this.log.info('3D map URL updated for ' + device.model);
      }
    } catch (e) {
      this.log.error('Error fetching 3D map URL: ' + e.message);
    }
  }

  async getType(element, createpath) {
    let write = false;
    if (createpath.toString().indexOf('.cleanset') != -1) {
      write = true;
    }
    if (createpath.replace) {
      createpath = createpath.replace(this.FORBIDDEN_CHARS, '_');
    }
    const type = element !== null ? typeof element : 'mixed';

    await this.extendObject(createpath, {
      type: 'state',
      common: {
        name: createpath,
        type: type,
        role: this.getRoleCleanset(element, write),
        write: write,
        read: true,
      },
      native: {},
    });
  }
  getRoleCleanset(element, write) {
    if (typeof element === 'boolean' && !write) {
      return 'indicator';
    }
    if (typeof element === 'boolean' && write) {
      return 'switch';
    }
    if (typeof element === 'number' && !write) {
      if (element && element.toString().length === 13) {
        if (element > 1500000000000 && element < 2000000000000) {
          return 'value.time';
        }
      } else if (element && element.toFixed().toString().length === 10) {
        if (element > 1500000000 && element < 2000000000) {
          return 'value.time';
        }
      }
      return 'value';
    }
    if (typeof element === 'number' && write) {
      return 'level';
    }
    if (typeof element === 'string') {
      return 'text';
    }
    return 'state';
  }

  async jsonFromString(str) {
    const matches = str.match(/[{\[]{1}([,:{}\[\]0-9.\-+Eaeflnr-u \n\r\t]|".*?")+[}\]]{1}/gis);
    return Object.assign({}, ...matches.map((m) => m)); //JSON.parse(m)));
  }
  async UpdateRoomSettings(RoomInd, ChangeType, ChangeVal) {
    this.log.debug('Update Room Settings: ' + RoomInd + ' ' + ChangeType + ' ' + ChangeVal);
    let stateSuctionLevel, stateWaterVolume, stateRepeats, stateCleaningMode, stateRoute;
    // Raum-ID = echte Segment-ID (native.roomId, an der Anlage hinterlegt). Fallback: letztes
    // Pfadsegment (ist derselbe cleanset-Schluessel). NICHT RoomOrder - die traf den falschen Raum.
    const RoomObj = await this.getObjectAsync(RoomInd);
    const RoomId =
      RoomObj && RoomObj.native && RoomObj.native.roomId != null
        ? Number(RoomObj.native.roomId)
        : parseInt(RoomInd.split('.').pop(), 10);

    const getStateValues = async () => {
      const stateSuctionLevelOb = await this.getStateAsync(RoomInd + '.Level');
      if (stateSuctionLevelOb) {
        stateSuctionLevel = stateSuctionLevelOb.val;
      }

      const stateWaterVolumeOb = await this.getStateAsync(RoomInd + '.WaterVolume');
      if (stateWaterVolumeOb) {
        stateWaterVolume = stateWaterVolumeOb.val;
      }

      const stateRepeatsOb = await this.getStateAsync(RoomInd + '.Repeat');
      if (stateRepeatsOb) {
        stateRepeats = stateRepeatsOb.val;
      }

      const stateCleaningModeOb = await this.getStateAsync(RoomInd + '.CleaningMode');
      if (stateCleaningModeOb) {
        stateCleaningMode = stateCleaningModeOb.val;
      }

      const stateRouteOb = await this.getStateAsync(RoomInd + '.Route');
      if (stateRouteOb) {
        stateRoute = stateRouteOb.val;
      }
    };

    await getStateValues();

    switch (ChangeType) {
      case 1:
        stateSuctionLevel = ChangeVal;
        break;
      case 2:
        stateWaterVolume = ChangeVal;
        break;
      case 3:
        stateRepeats = ChangeVal;
        break;
      case 4:
        stateCleaningMode = ChangeVal;
        break;
      case 5:
        stateRoute = ChangeVal;
        break;
    }

    const TosRetString = JSON.stringify({
      customeClean: [[RoomId, stateSuctionLevel, stateWaterVolume, stateRepeats, stateCleaningMode, stateRoute]],
    });

    return TosRetString;
  }
  /**
   * cleaning-sequence (F10a, Option 3): validates a room-order array and persists it.
   *
   * No longer sends cleanOrder to the device — that MIoT call (siid 6 / aiid 2) raced
   * against Part C's start-custom-clean send with no ordering guarantee between the two
   * independent HTTPS calls. Instead, _buildCustomRoomCleaningSelects() sorts the selects
   * array by this order right before the next .start=true, so the order arrives atomically
   * with the start command itself — deterministic regardless of timing between state writes.
   *
   * Runs steps 3-4+7-8 of the original design (see F10A_LIVE_TEST_ANALYSE.md Teil F):
   * array/int/uniqueness checks, room-existence against the active map's areaInfo, a
   * busy-guard, and the .active / .apply state updates. The stateChange handler only reads
   * and JSON-parses the .order state and then calls this. Kept as its own method so it can
   * be driven directly from a REPL/script during testing.
   *
   * @param {string} deviceId
   * @param {number[]} order  room IDs in cleaning order (already JSON-parsed)
   * @returns {Promise<boolean>} true if the sequence was accepted (.active set), false if
   *                             it was rejected by validation/busy-guard
   */
  async UpdateCleaningSequence(deviceId, order) {
    const _applyPath = `${deviceId}.remote.cleaning-sequence.apply`;

    // 3. validation
    //    - must be an array
    if (!Array.isArray(order)) {
      this.log.error('cleaning-sequence: order must be a JSON array of room IDs');
      await this.setStateAsync(_applyPath, false, true);
      return false;
    }
    //    - every element must be a positive integer
    if (!order.every(v => typeof v === 'number' && Number.isInteger(v) && v > 0)) {
      this.log.error(
        `cleaning-sequence: order must contain positive integers only: ${JSON.stringify(order)}`,
      );
      await this.setStateAsync(_applyPath, false, true);
      return false;
    }
    //    - all elements must be unique
    if (new Set(order).size !== order.length) {
      this.log.error(
        `cleaning-sequence: order must not contain duplicate room IDs: ${JSON.stringify(order)}`,
      );
      await this.setStateAsync(_applyPath, false, true);
      return false;
    }
    //    - every room ID must exist in the active map's areaInfo. The active map id lives
    //      in remote.custom-room-cleaning.active-map (values like "1" or "53" for Multi-
    //      Floor setups). status.map-object-name is NOT the source of truth here — it
    //      references the recovery slot, not the currently displayed/active map.
    const _mapIdSt = await this.getStateAsync(`${deviceId}.remote.custom-room-cleaning.active-map`);
    const _activeMapId = _mapIdSt && _mapIdSt.val != null ? String(_mapIdSt.val).trim() : '';
    if (!_activeMapId || !/^\d+$/.test(_activeMapId)) {
      this.log.error(
        `cleaning-sequence: cannot determine active map id, ` +
          `remote.custom-room-cleaning.active-map = "${_activeMapId}"`,
      );
      await this.setStateAsync(_applyPath, false, true);
      return false;
    }
    const _areaStates = await this.getStatesAsync(
      `${deviceId}.map.maps.${_activeMapId}.info.areaInfo.*`,
    );
    // Room id is the token right after ".areaInfo." — the matched states are nested
    // (areaInfo.<roomId>.<field>), so the last path segment is a field name, not the id.
    const _knownRoomIds = new Set();
    for (const _k of Object.keys(_areaStates)) {
      const _m = _k.match(/\.areaInfo\.(\d+)(?:\.|$)/);
      if (_m) {
        _knownRoomIds.add(Number(_m[1]));
      }
    }
    const _unknown = order.filter(rid => !_knownRoomIds.has(rid));
    if (_unknown.length > 0) {
      this.log.error(
        `cleaning-sequence: room IDs ${JSON.stringify(_unknown)} are not in the active map ` +
          `${_activeMapId} (known: ${JSON.stringify([..._knownRoomIds])})`,
      );
      await this.setStateAsync(_applyPath, false, true);
      return false;
    }

    // 4. block while a cleaning task is running
    const _stateSt = await this.getStateAsync(`${deviceId}.status.state`);
    const _taskSt = await this.getStateAsync(`${deviceId}.status.task-status`);
    const _busyStates = [1, 4, 5, 7, 25];
    const _stateVal = _stateSt && _stateSt.val != null ? Number(_stateSt.val) : null;
    const _taskVal = _taskSt && _taskSt.val != null ? Number(_taskSt.val) : 0;
    if (_busyStates.includes(_stateVal) || _taskVal !== 0) {
      this.log.warn(
        `cleaning-sequence: device is busy (state=${_stateVal}, task-status=${_taskVal}), apply aborted`,
      );
      await this.setStateAsync(_applyPath, false, true);
      return false;
    }

    // 5. no MIoT send here (Option 3) — order is applied via the selects array on the
    //    next .start=true, see _buildCustomRoomCleaningSelects(). Debug-only trace.
    this.log.debug(
      `cleaning-sequence: order stored, will be applied via selects on next start: ${JSON.stringify(order)}`,
    );

    // 7. mark the sequence active (the widget can already use this, independent of the send)
    await this.setStateAsync(`${deviceId}.remote.cleaning-sequence.active`, true, true);

    // 8. reset the .apply button
    await this.setStateAsync(_applyPath, false, true);
    return true;
  }
  async refreshToken() {
    await this.requestClient({
      method: 'post',
      url: `https://${this.brand.domain}/dreame-auth/oauth/token`,
      headers: {
        ...this.getHeaders(),
        'content-type': 'application/x-www-form-urlencoded',
      },
      data: {
        grant_type: 'refresh_token',
        refresh_token: this.session.refresh_token,
      },
    })
      .then((response) => {
        this.log.debug('Login response: ' + JSON.stringify(response.data));
        this.session = response.data;
        this.setState('info.connection', true, true);
        //reconnect mqtt
        this.connectMqtt();
      })
      .catch((error) => {
        this.log.error('Refresh Token  error: ' + error);
        error.response && this.log.error('Refresh Token error response: ' + JSON.stringify(error.response.data));
        this.setState('info.connection', false, true);
      });
  }
  /**
   * Is called when adapter shuts down - callback has to be called under any circumstances!
   * @param {() => void} callback
   */
  onUnload(callback) {
    try {
      // this.setInterval()/this.setTimeout() (repochecker S5004/S5005) raeumen beim
      // Adapter-Stopp ohnehin automatisch alle offenen Timer auf -- die manuellen Clears
      // hier bleiben trotzdem stehen (schadet nicht, doppelt haelt besser) und decken jetzt
      // zusaetzlich refreshTokenTimeout/refreshTimeout ab, die vorher gar nicht aufgeraeumt
      // wurden.
      this.updateInterval && this.clearInterval(this.updateInterval);
      this.mowerMapInterval && this.clearInterval(this.mowerMapInterval);
      this.refreshTokenInterval && this.clearInterval(this.refreshTokenInterval);
      this.refreshTokenTimeout && this.clearTimeout(this.refreshTokenTimeout);
      this.refreshTimeout && this.clearTimeout(this.refreshTimeout);
      for (const _timer of Object.values(this._waterboxRemovalTimers || {})) {
        if (_timer && _timer !== 'confirmed') this.clearTimeout(_timer);
      }
      this.mqttClient && this.mqttClient.end();

      callback();
    } catch (e) {
      callback();
    }
  }
  /**
   * Is called if a subscribed state changes
   * @param {string} id
   * @param {ioBroker.State | null | undefined} state
   */
  async onStateChange(id, state) {
    if (state) {
      const sf25Device = this.deviceArray.find((d) => isSF25(d) && String(d.did) === id.split('.')[2]);
      if (sf25Device) {
        await this.sf25.handleSF25State(sf25Device, id, state);
        return;
      }
      // custom-room-cleaning.start is a command (role:button) and must arrive with
      // ack:false. An ack:true write (e.g. a manual value edit rather than a control
      // click) would otherwise be silently skipped by the ack check below with no
      // trace anywhere - make that failure mode visible instead.
      if (state.ack && id.endsWith('.remote.custom-room-cleaning.start')) {
        this.log.warn(
          `custom-room-cleaning: start received with ack=true, ignored (expected ack=false for a command)`,
        );
      }
      // Tank-Verbrauch (D1b, siehe TANK_ANALYSE.md 3.2): status.self-wash-base-status kommt
      // immer mit ack:true vom Geraete-Polling. Alter Wert wird selbst gecacht, da onStateChange
      // nur den neuen Wert liefert und der DB-Wert zu diesem Zeitpunkt bereits ueberschrieben ist.
      // _lastWashBaseStatus startet leer in onReady -> kein Fehltrigger beim ersten Event nach Restart.
      if (state.ack && id.endsWith('.status.self-wash-base-status')) {
        const _deviceId = id.split('.')[2];
        const _prevWashStatus = this._lastWashBaseStatus[_deviceId];
        this._lastWashBaseStatus[_deviceId] = state.val;
        if (_prevWashStatus === 1 && state.val === 0) {
          const _tankBase = `${_deviceId}.config.tank`;
          const _counterState = await this.getStateAsync(`${_tankBase}.wash-counter`);
          const _newCount = (Number(_counterState && _counterState.val) || 0) + 1;
          await this.setState(`${_tankBase}.wash-counter`, _newCount, true);
          this.log.info(`Tank: wash-counter fuer ${_deviceId} erhoeht auf ${_newCount} (self-wash-base-status 1->0)`);
          await this._recalcTank(_deviceId);
        }
        return;
      }
      // Tank-Auto-Reset (D1c, siehe TANK_ANALYSE.md 5.3): status.clean-water-tank-status
      // (siid 27, piid 1, Stations-Seite, lib/specs/station.js) kommt wie self-wash-base-status
      // immer mit ack:true vom Geraete-Polling. Live bestaetigt per TANK-DIAG-Log (David,
      // 2026-07-27): 1=Tank raus, 2=wieder rein (Zwischenzustand, zaehlt als installiert), 0=
      // normal installiert. Zwischenzeitlich faelschlich auf status.water-tank (siid 4, piid 6,
      // Roboter-Seite) umgestellt worden -- Live-Check auf der laufenden Instanz zeigte, dass
      // dieser State sich beim Tank-Rausziehen gar nicht mitbewegt (Wert blieb bei 1, letzte
      // Aenderung Stunden zuvor) und damit fuer diese Erkennung ungeeignet ist. Zurueckkorrigiert
      // auf clean-water-tank-status. Statt eines separaten Wert-Caches dient ein laufender/
      // abgelaufener setTimeout selbst als Zustand: solange ein Timer fuer ein Geraet existiert,
      // gilt der Tank als "gerade entfernt". Feuert der Timer, wird der Eintrag auf 'confirmed'
      // gesetzt (Schwelle ueberschritten, Tank noch draussen). Kommt der Tank vor Ablauf der
      // Schwelle zurueck, wird der Timer einfach gecancelt - kein Reset. _waterboxRemovalTimers
      // startet leer in onReady -> ein Geraet, das beim Start bereits als "installiert" gemeldet
      // wird, loest nichts aus.
      if (state.ack && id.endsWith('.status.clean-water-tank-status')) {
        const _deviceId = id.split('.')[2];
        const _tankRemoved = state.val === 1; // "Not installed" (0=Installed, 2=Low water gelten als "drin")
        const _existingTimer = this._waterboxRemovalTimers[_deviceId];

        if (_tankRemoved) {
          if (!_existingTimer) {
            this._waterboxRemovalTimers[_deviceId] = this.setTimeout(() => {
              this._waterboxRemovalTimers[_deviceId] = 'confirmed';
            }, WATERBOX_REMOVAL_THRESHOLD_MS);
          }
        } else if (_existingTimer) {
          if (_existingTimer === 'confirmed') {
            const _tankBase = `${_deviceId}.config.tank`;
            await this.setState(`${_tankBase}.wash-counter`, 0, true);
            this.log.info(
              `Tank: wash-counter fuer ${_deviceId} zurueckgesetzt (Frischwassertank laenger als ${WATERBOX_REMOVAL_THRESHOLD_MS / 1000} Sekunden draussen)`,
            );
            await this._recalcTank(_deviceId);
          } else {
            this.clearTimeout(_existingTimer);
          }
          delete this._waterboxRemovalTimers[_deviceId];
        }
        return;
      }
      // Rebuild der Shortcut-Objekte bei Aenderung von status.shortcuts
      // (deckt initialen Poll, MQTT-Push und Adapter-Restart einheitlich ab)
      if (id.endsWith('.status.shortcuts') && state && state.ack) {
        const parts = id.split('.');
        const did = parts[2];
        const device = this.deviceArray && this.deviceArray.find((d) => d.did === did);
        if (device && (this.isMower(device) || this.isVacuum(device))) {
          this.parseShortcuts(did, state.val);
        }
        return;
      }
      // Rebuild der Termin-Objekte bei Aenderung von status.schedule
      // (deckt initialen Poll, MQTT-Push und Adapter-Restart einheitlich ab)
      if (id.endsWith('.status.schedule') && state && state.ack) {
        const parts = id.split('.');
        const did = parts[2];
        const device = this.deviceArray && this.deviceArray.find((d) => d.did === did);
        if (device && (this.isMower(device) || this.isVacuum(device))) {
          this.parseSchedule(did, state.val);
        }
        return;
      }
      if (!state.ack) {
        const deviceId = id.split('.')[2];
        const folder = id.split('.')[3];
        let command = id.split('.')[4];
        this.log.debug(`Receive command ${command} for ${deviceId} in folder ${folder} with value ${state.val} `);
        // let type;
        if (command) {
          // type = command.split("-")[1];
          command = command.split('-')[0];
        }
        if (id.split('.')[4] === 'Refresh') {
          this.updateDevicesViaSpec();
          return;
        }
        if (id.split('.')[4] === 'fetchMap') {
          const device = this.deviceArray.filter((obj) => {
            return obj.did === deviceId;
          })[0];
          if (this.isMower(device)) {
            this.getMowerMap(device);
            return;
          }
          this.getMap(device, false);
          return;
        }
        if (id.split('.')[4] === 'generate-3dmap') {
          const device = this.deviceArray.find((obj) => obj.did === deviceId);
          if (!this.isMower(device)) return;
          this.log.info('Generating 3D LIDAR map for ' + device.model);
          await this.setState(device.did + '.status.3dmap-progress', 0, true);
          await this.setState(device.did + '.status.3dmap-url', '', true);
          await this.sendMowerCommand(device, { m: 'a', p: 0, o: 10, d: { idx: 0 } });
          this.log.info('3D map generation triggered, waiting for MQTT progress updates');
          return;
        }
        if (id.split('.')[4] === 'request-wifi-map') {
          const device = this.deviceArray.find((obj) => obj.did === deviceId);
          if (!this.isMower(device)) return;
          this.log.info('Requesting WiFi signal map for ' + device.model);
          await this.sendCommand({
            did: device.did,
            method: 'action',
            params: { did: device.did, siid: 6, aiid: 4, in: [] },
          });
          this.setTimeout(() => this.fetchWifiMap(device), 30000);
          return;
        }
        // Shortcut start button (native.shortcutId)
        if (id.includes('.shortcuts.') && id.endsWith('.start')) {
          const stateObjSc = await this.getObjectAsync(id);
          if (stateObjSc && stateObjSc.native && stateObjSc.native.shortcutId !== undefined) {
            const device = this.deviceArray.find((obj) => obj.did === deviceId);
            if (!device || (!this.isMower(device) && !this.isVacuum(device))) return;
            const scId = String(stateObjSc.native.shortcutId);
            this.log.info(`Starting shortcut ${scId} for ${device.model}`);
            await this.sendCommand({
              did: device.did,
              method: 'action',
              params: {
                did: device.did,
                siid: 4,
                aiid: 1,
                in: [
                  { piid: 1, value: 25 },
                  { piid: 10, value: scId },
                ],
              },
            });
            return;
          }
        }
        // Termin-Toggle (schedule.<id>.enabled): schreibt Feld[1] im status.schedule-Blob
        if (id.includes('.schedule.') && id.endsWith('.enabled')) {
          const device = this.deviceArray.find((obj) => obj.did === deviceId);
          if (!device || (!this.isMower(device) && !this.isVacuum(device))) return;
          const idParts = id.split('.');
          const scheduleId = idParts[idParts.length - 2];
          // Orphan-Schutz: verweist der Termin auf einen geloeschten Shortcut, blockiert
          // auch die App den Toggle client-seitig (siehe SHORTCUTS_SCHEDULE_ANALYSE.md
          // Runde 2 Block 4b) - hier spiegeln statt an ein ungueltiges Ziel zu schreiben.
          const orphanState = await this.getStateAsync(`${deviceId}.schedule.${scheduleId}.orphan`);
          if (orphanState && orphanState.val) {
            this.log.warn(
              `Termin ${scheduleId} verweist auf einen geloeschten Shortcut (verwaist) - Toggle wird nicht ans Geraet gesendet`,
            );
            await this.setState(id, state.val, false);
            return;
          }
          const scheduleSt = await this.getStateAsync(`${deviceId}.status.schedule`);
          const oldBlob = (scheduleSt && scheduleSt.val) || '';
          const segments = oldBlob.split(';');
          const idx = segments.findIndex((seg) => seg.split('-')[0] === scheduleId);
          if (idx === -1) {
            this.log.warn(`Termin ${scheduleId} nicht in status.schedule gefunden, Toggle abgebrochen`);
            await this.setState(id, state.val, false);
            return;
          }
          // Rollback-Sicherung: alten Blob VOR dem Schreiben sichern.
          await this.setState(`${deviceId}.schedule._backup`, oldBlob, true);
          const fields = segments[idx].split('-');
          fields[1] = state.val ? '1' : '0';
          segments[idx] = fields.join('-');
          const newBlob = segments.join(';');
          const result = await this.sendCommand({
            did: deviceId,
            method: 'set_properties',
            params: [{ did: deviceId, siid: 8, piid: 2, value: newBlob }],
          });
          const ok = result && Array.isArray(result.result) && result.result[0] && result.result[0].code === 0;
          if (ok) {
            this.log.info(`Termin ${scheduleId} enabled=${state.val}`);
            await this.setState(id, state.val, true);
          } else {
            this.log.error(`Termin ${scheduleId} Toggle fehlgeschlagen: ${JSON.stringify(result)}`);
            await this.setState(id, state.val, false);
          }
          return;
        }
        // go-to-point: drive to a map coordinate without cleaning
        if (id.includes('.remote.go-to-point.')) {
          const _gtpBase = `${deviceId}.remote.go-to-point`;
          if (id.endsWith('.use-current-position')) {
            const _robot = await this.getStateAsync(`${deviceId}.map.robot`);
            const _pos = _robot ? parsePositionPair(_robot.val) : null;
            if (!_pos) {
              this.log.warn(
                'go-to-point: no usable robot position available. Map data is needed for this — enable "getMap" or wait for the robot to report a map.',
              );
            } else {
              await this.setState(`${_gtpBase}.x`, _pos.x, true);
              await this.setState(`${_gtpBase}.y`, _pos.y, true);
              this.log.info(`go-to-point: took current position ${_pos.x}/${_pos.y}`);
            }
            await this.setStateAsync(id, false, true);
            return;
          }
          if (id.endsWith('.start')) {
            const _xs = await this.getStateAsync(`${_gtpBase}.x`);
            const _ys = await this.getStateAsync(`${_gtpBase}.y`);
            const _x = Number(_xs && _xs.val);
            const _y = Number(_ys && _ys.val);
            const _in = buildGoToPointIn(_x, _y);
            if (!_in) {
              this.log.warn('go-to-point: x and y must both be set to a number before starting');
              await this.setStateAsync(id, false, true);
              return;
            }
            this.log.info(`go-to-point start: ${_x}/${_y}`);
            await this.sendCommand({
              did: deviceId,
              method: 'action',
              params: { did: deviceId, siid: 4, aiid: 1, in: _in },
            });
            await this.setStateAsync(id, false, true);
            return;
          }
          // x / y themselves carry no device command
          return;
        }
        // custom-room-cleaning: bidirectional sync between checkboxes and customCommand
        if (id.includes('.remote.custom-room-cleaning.')) {
          const _crcParts = id.split('.');
          // Part A — Checkbox changed → rebuild customCommand
          if (_crcParts[5] && _crcParts[5].startsWith('map-') && _crcParts[6]) {
            const _mapGroup = _crcParts[5];
            const _selects = await this._buildCustomRoomCleaningSelects(deviceId, _mapGroup);
            await this.setState(
              `${deviceId}.remote.custom-room-cleaning.customCommand`,
              JSON.stringify({ selects: _selects }),
              true,
            );
            return;
          }
          // Part A2 — active-map changed → rebuild customCommand from the newly selected map's
          // checkboxes (otherwise customCommand keeps holding roomIds from whichever map's
          // checkbox was clicked last, which may no longer match the now-active map).
          if (_crcParts[5] === 'active-map') {
            const _newActiveMapId =
              state.val !== null && state.val !== undefined && state.val !== '' ? String(state.val) : null;
            if (_newActiveMapId) {
              const _selects = await this._buildCustomRoomCleaningSelects(deviceId, `map-${_newActiveMapId}`);
              await this.setState(
                `${deviceId}.remote.custom-room-cleaning.customCommand`,
                JSON.stringify({ selects: _selects }),
                true,
              );
            }
            return;
          }
          // Part A3 — repeats changed → clamp to 1..3, ack, and rebuild customCommand for active map
          if (_crcParts[5] === 'repeats') {
            const _rawRepeats = Number(state.val);
            const _clampedRepeats = Number.isFinite(_rawRepeats)
              ? Math.min(3, Math.max(1, Math.round(_rawRepeats)))
              : 1;
            await this.setStateAsync(id, _clampedRepeats, true);
            const _activeMapSt = await this.getStateAsync(`${deviceId}.remote.custom-room-cleaning.active-map`);
            const _activeMapId =
              _activeMapSt && _activeMapSt.val !== null && _activeMapSt.val !== undefined && _activeMapSt.val !== ''
                ? String(_activeMapSt.val)
                : null;
            if (_activeMapId) {
              const _selects = await this._buildCustomRoomCleaningSelects(deviceId, `map-${_activeMapId}`);
              await this.setState(
                `${deviceId}.remote.custom-room-cleaning.customCommand`,
                JSON.stringify({ selects: _selects }),
                true,
              );
            }
            return;
          }
          // Part B — customCommand edited directly → sync checkboxes of active map
          if (_crcParts[5] === 'customCommand') {
            let _parsed;
            try {
              _parsed = JSON.parse(String(state.val));
            } catch (_e) {
              this.log.warn(`custom-room-cleaning: invalid JSON in customCommand: ${state.val}`);
              return;
            }
            const _activeMapSt = await this.getStateAsync(
              `${deviceId}.remote.custom-room-cleaning.active-map`,
            );
            const _activeMapId = _activeMapSt && _activeMapSt.val ? String(_activeMapSt.val) : null;
            if (!_activeMapId) {
              this.log.warn('custom-room-cleaning: active-map not set, cannot sync checkboxes from customCommand');
              return;
            }
            const _cbStatesB = await this.getStatesAsync(
              `${deviceId}.remote.custom-room-cleaning.map-${_activeMapId}.*`,
            );
            // Build roomId → checkboxPath map
            const _cbMap = new Map();
            for (const _cbId of Object.keys(_cbStatesB)) {
              const _cbObj = await this.getObjectAsync(_cbId);
              if (_cbObj && _cbObj.native && _cbObj.native.roomId !== undefined) {
                _cbMap.set(_cbObj.native.roomId, _cbId);
              }
            }
            // Warn about room IDs in customCommand not present in active map
            const _roomIdsInCmd = (_parsed.selects || []).map(e => e[0]);
            for (const _rid of _roomIdsInCmd) {
              if (!_cbMap.has(_rid)) {
                this.log.warn(
                  `custom-room-cleaning: unknown roomId ${_rid} in customCommand (not in active map ${_activeMapId})`,
                );
              }
            }
            // Update all checkboxes with ack:true (prevents Part A from re-triggering)
            const _checkedSet = new Set(_roomIdsInCmd);
            for (const [_roomId, _cbPath] of _cbMap) {
              await this.setState(_cbPath, _checkedSet.has(_roomId), true);
            }
            return;
          }
          // Part C — start button → send cleaning command
          if (_crcParts[5] === 'start' && state.val) {
            // customized-cleaning-Vorbedingung entfernt am 25.07. Live-Test hat gezeigt, dass
            // das Geraet die Bedingung nicht braucht - Fall B in WIDGET_SESSION_STATUS.
            this._crcStartInFlight = this._crcStartInFlight || new Set();
            if (this._crcStartInFlight.has(deviceId)) {
              this.log.warn('custom-room-cleaning: start already in progress, ignoring duplicate trigger');
              return;
            }
            this._crcStartInFlight.add(deviceId);
            try {
              const _startActiveMapSt = await this.getStateAsync(
                `${deviceId}.remote.custom-room-cleaning.active-map`,
              );
              const _startActiveMapId =
                _startActiveMapSt && _startActiveMapSt.val ? String(_startActiveMapSt.val) : null;
              if (!_startActiveMapId) {
                this.log.warn('custom-room-cleaning: active-map not set, start aborted');
                await this.setStateAsync(id, false, true);
                return;
              }
              // Recompute fresh from the checkboxes of the active map instead of trusting the
              // persisted customCommand value, which may still hold roomIds from a different map
              // (e.g. left over from a checkbox click before active-map was switched).
              const _selects = await this._buildCustomRoomCleaningSelects(deviceId, `map-${_startActiveMapId}`);
              if (_selects.length === 0) {
                this.log.warn('custom-room-cleaning: kein Raum ausgewählt für aktive Map, Start abgebrochen');
                await this.setStateAsync(id, false, true);
                return;
              }
              // cleaning-mode-Bug-Fix (live bestaetigt 2026-07-25, siehe
              // WIDGET_SESSION_STATUS.md): Geraet uebernimmt bei Multi-Raum-Reinigung Modus/
              // Saug/Wasser/Route nur, wenn sie kurz VOR dem Start nochmal explizit gesetzt
              // werden. Siehe _preSendCleaningProperties()-Kommentarkopf.
              await this._preSendCleaningProperties(deviceId);
              const _selectsJson = JSON.stringify({ selects: _selects });
              // Keep customCommand in sync with what is actually sent.
              await this.setState(`${deviceId}.remote.custom-room-cleaning.customCommand`, _selectsJson, true);
              this.log.info(`custom-room-cleaning start: ${_selectsJson}`);
              await this.sendCommand({
                did: deviceId,
                method: 'action',
                params: {
                  did: deviceId,
                  siid: 4,
                  aiid: 1,
                  in: [
                    { piid: 1, value: 18 },
                    { piid: 10, value: _selectsJson },
                  ],
                },
              });
              await this.setStateAsync(id, false, true);
            } finally {
              this._crcStartInFlight.delete(deviceId);
            }
            return;
          }
          // Any other sub-state (e.g. active-map): no device command needed
          return;
        }
        // cleaning-sequence (F10a): .apply button -> validate the persisted order and
        // (once live-test 2 has confirmed the interaction) send cleanOrder to the device.
        // siid 6 / aiid 2 / piid 4, empirically verified 2026-08-29 with Dreame X40 Ultra.
        // See F10A_LIVE_TEST_ANALYSE.md Teil F, CLEANING_SEQUENCE_ANALYSE.md.
        if (id.endsWith('.remote.cleaning-sequence.apply') && state.val === true) {
          // 1. read the persisted order
          const _cseqOrderSt = await this.getStateAsync(`${deviceId}.remote.cleaning-sequence.order`);
          const _cseqOrderRaw = _cseqOrderSt && _cseqOrderSt.val != null ? String(_cseqOrderSt.val) : '';

          // 2. parse as JSON array; everything after this (validation, busy-guard, payload,
          //    blocker log, .active/.apply updates) lives in UpdateCleaningSequence().
          let _cseqOrder;
          try {
            _cseqOrder = JSON.parse(_cseqOrderRaw);
          } catch (_e) {
            this.log.error(`cleaning-sequence: order is not valid JSON: ${_cseqOrderRaw}`);
            await this.setStateAsync(id, false, true);
            return;
          }
          await this.UpdateCleaningSequence(deviceId, _cseqOrder);
          return;
        }
        // config.tank: Nutzer/Widget aendert Tank-Einstellungen - Wert uebernehmen (ack:true),
        // dann Restwasser/Restwaeschen/Status neu berechnen. Siehe TANK_ANALYSE.md.
        if (id.includes('.config.tank.')) {
          const _tankIdParts = id.split('.');
          const _tankStateId = _tankIdParts[_tankIdParts.length - 1];
          const _writableTankStates = [
            'capacity-ml',
            'ml-per-wash',
            'warn-threshold-pct',
            'critical-threshold-pct',
            'wash-counter',
          ];
          if (_writableTankStates.includes(_tankStateId)) {
            await this.setState(id, state.val, true);
            await this._recalcTank(deviceId);
          }
          return;
        }
        // Plugin CFG SET/ACTION remotes (cfgKey or actionOp or autoSwitchKey or mowAction in native)
        const stateObjCfg = await this.getObjectAsync(id);
        if (
          stateObjCfg &&
          stateObjCfg.native &&
          (stateObjCfg.native.cfgKey ||
            stateObjCfg.native.actionOp !== undefined ||
            stateObjCfg.native.autoSwitchKey ||
            stateObjCfg.native.mowAction)
        ) {
          const device = this.deviceArray.find((obj) => obj.did === deviceId);
          if (stateObjCfg.native.autoSwitchKey) {
            if (!device || (!this.isMower(device) && !this.isVacuum(device))) return;
            const key = stateObjCfg.native.autoSwitchKey;
            const payload = JSON.stringify({ k: key, v: Number(state.val) });
            this.log.info(`Set AutoSwitch ${key}=${state.val}`);
            await this.sendCommand({
              did: device.did,
              method: 'set_properties',
              params: [{ did: device.did, siid: 4, piid: 50, value: payload }],
            });
            return;
          }
          if (!device || !this.isMower(device)) return;
          if (stateObjCfg.native.mowAction) {
            // Mower start-mow action: {m:'a', p:0, o:N, d:<template-driven>}
            const { o, dTemplate } = stateObjCfg.native.mowAction;
            const payload = { m: 'a', p: 0, o };
            if (dTemplate === 'region') {
              // Zone list — accept "1,3" CSV or "[1,3]" JSON
              let region;
              const raw = String(state.val || '').trim();
              if (!raw) {
                this.log.warn(`mow-zone: empty region, ignoring`);
                return;
              }
              try {
                region = raw.startsWith('[') ? JSON.parse(raw) : raw.split(',').map((s) => parseInt(s.trim(), 10));
              } catch (e) {
                this.log.error(`mow-zone: cannot parse "${raw}" as region list: ${e.message}`);
                return;
              }
              if (!Array.isArray(region) || region.some((n) => !Number.isFinite(n))) {
                this.log.error(`mow-zone: region must be a list of integers, got ${JSON.stringify(region)}`);
                return;
              }
              payload.d = { region };
            } else if (dTemplate === 'idx') {
              const idx = Number(state.val);
              if (!Number.isFinite(idx)) {
                this.log.error(`mow-change-map: idx must be a number, got ${state.val}`);
                return;
              }
              payload.d = { idx };
            } else if (dTemplate === 'raw') {
              try {
                payload.d = JSON.parse(String(state.val));
              } catch (e) {
                this.log.error(`mowAction o=${o}: invalid JSON payload: ${e.message}`);
                return;
              }
            }
            this.log.info(`Mower action o=${o} payload=${JSON.stringify(payload.d || {})} for ${device.model}`);
            await this.sendMowerCommand(device, payload);
          } else if (stateObjCfg.native.actionOp !== undefined) {
            // Action command: {m:'a', p:0, o:actionOp}
            this.log.info(`Mower action o=${stateObjCfg.native.actionOp} for ${device.model}`);
            await this.sendMowerCommand(device, { m: 'a', p: 0, o: stateObjCfg.native.actionOp });
          } else if (stateObjCfg.native.resetIndex !== undefined) {
            // Reset single consumable: read current CMS, set target index to 0, write back
            const cfgResult = await this.sendMowerCommand(device, { m: 'g', t: 'CFG' });
            if (cfgResult && cfgResult.d && Array.isArray(cfgResult.d.CMS)) {
              const cms = [...cfgResult.d.CMS];
              cms[stateObjCfg.native.resetIndex] = 0;
              this.log.info(`Reset consumable index ${stateObjCfg.native.resetIndex}: ${JSON.stringify(cms)}`);
              await this.sendMowerCommand(device, { m: 's', t: 'CMS', d: { value: cms } });
            } else {
              this.log.warn('Could not read current CMS values for reset');
            }
          } else if (stateObjCfg.native.preIndex !== undefined) {
            // PRE read-modify-write: read current PRE array, replace index, send back
            const cfgResult = await this.sendMowerCommand(device, { m: 'g', t: 'CFG' });
            if (cfgResult && cfgResult.d && Array.isArray(cfgResult.d.PRE)) {
              const pre = [...cfgResult.d.PRE];
              pre[stateObjCfg.native.preIndex] = Number(state.val);
              this.log.info(`Set PRE[${stateObjCfg.native.preIndex}]=${state.val}: ${JSON.stringify(pre)}`);
              await this.sendMowerCommand(device, { m: 's', t: 'PRE', d: { value: pre } });
            } else {
              this.log.warn('Could not read current PRE values');
            }
          } else {
            // CFG SET command: {m:'s', t:cfgKey, d:{value:X}} or d:parsed JSON
            const cfgKey = stateObjCfg.native.cfgKey;
            let payload;
            if (typeof state.val === 'string') {
              try {
                payload = JSON.parse(state.val);
              } catch (e) {
                this.log.error(`Invalid JSON for ${cfgKey}: ${state.val}`);
                return;
              }
            } else {
              payload = { value: state.val };
            }
            this.log.info(`Set mower CFG ${cfgKey}: ${JSON.stringify(payload)}`);
            await this.sendMowerCommand(device, { m: 's', t: cfgKey, d: payload });
          }
          // Reload settings after change
          this.setTimeout(() => this.loadMowerSettings(device), 2000);
          return;
        }
        //{"id":0,"method":"app_start","params":[{"clean_mop":0}]}

        const stateObject = await this.getObjectAsync(id);

        const requestId = Math.floor(Math.random() * 9000) + 1000;

        const data = {
          did: deviceId,
          id: requestId,
          data: {
            did: deviceId,
            id: requestId,
            method: 'action',
            params: {},
            from: 'XXXXXX',
          },
        };
        if (stateObject && stateObject.native.piid) {
          data.data.method = 'set_properties';
          const wSiid = stateObject.native.siid;
          const wPiid = stateObject.native.piid;
          const compoundKey = `${wSiid}-${wPiid}`;
          const compoundMeta = this.specMetaDict?.[deviceId]?.[compoundKey];
          let writeValue = state.val;
          // Boolean-Schalter (type:boolean/role:switch) muessen als Zahl 1/0 gesendet werden,
          // NICHT als true/false. Das Geraet lehnt einen rohen Boolean mit code:-1 ab
          // (nachgewiesen an customized-cleaning 4-26: value:true -> code -1, value:1 -> code 0).
          // Richtet sich nach der State-Definition, nicht nach dem Laufzeitwert.
          if (stateObject.common && stateObject.common.type === 'boolean') {
            writeValue = state.val ? 1 : 0;
          }
          if (compoundMeta?.encode) {
            // War bis 2026-07-25 ein reiner Cache-Read mit Abbruch bei Fehltreffer (siehe
            // Git-Historie) — jetzt _ensureRawCompound(): cacht wie zuvor aus MQTT-Pushes,
            // fragt aber zusaetzlich EINMALIG aktiv per gezieltem HTTP get_properties nach,
            // wenn noch nichts gecacht ist, statt nur auf einen zufaelligen Push zu warten
            // (Live-Beleg: main.js Kommentar dort, cleaning-mode-Bug-Diagnose 2026-07-25).
            const rawCompound = await this._ensureRawCompound(deviceId, wSiid, wPiid, compoundKey);
            if (rawCompound === undefined) {
              // Rohwert weder gecacht noch per gezieltem Read zu bekommen. Abbruch statt
              // Raten (z.B. 0): wuerde die ungenutzten gepackten Bits (humidity, area)
              // stillschweigend zerstoeren.
              this.log.warn(
                `Write aborted for ${compoundKey}: raw compound not yet received from device. ` +
                `Trigger an MQTT push first (e.g. change a setting in the app).`,
              );
              return;
            }
            const encodeDevice = this.deviceArray.find((d) => String(d.did) === String(deviceId));
            writeValue = compoundMeta.encode(
              Number(state.val),
              rawCompound,
              encodeDevice && this.deviceHasMopPadLifting(encodeDevice),
            );
            this.log.info(`Compound encode ${compoundKey}: field=${state.val}, raw=${rawCompound} → ${writeValue}`);
            // Self-prime fuer die naechste Schreibung in dieser Session (z.B. den naechsten
            // Schritt der _preSendCleaningProperties-Kette) -- optimistisch VOR der
            // HTTP-Bestaetigung, wie der gesamte compoundRaw-Cache ohnehin nur ein
            // Best-Effort-Spiegel ist (auch die MQTT-Push-Befuellung hat keine
            // Erfolgsgarantie). Scheitert der Send doch, ist der gecachte Rohwert fuer
            // einen Zyklus leicht stale -- kein neues Risiko, nur schneller wieder nutzbar
            // als "auf den naechsten Zufalls-Push warten".
            this.compoundRaw[deviceId] = this.compoundRaw[deviceId] || {};
            this.compoundRaw[deviceId][compoundKey] = writeValue;
          }
          // miIO/Dreame cloud expects an array of property objects, not a single object.
          // Sending a bare object is silently ignored by the device — see official APK
          // (Ljava/util/List;) and HA dreame_vacuum protocol.set_property().
          data.data.params = [
            {
              did: deviceId,
              siid: wSiid,
              piid: wPiid,
              value: writeValue,
            },
          ];
        }
        if (stateObject && stateObject.native.aiid) {
          data.data.params = {
            did: deviceId,
            siid: stateObject.native.siid,
            aiid: stateObject.native.aiid,
          };
          if (typeof state.val === 'boolean') {
            data.data.params['in'] = [];
          } else {
            try {
              data.data.params['in'] = JSON.parse(state.val);
            } catch (error) {
              this.log.error(error);
              return;
            }
          }
          const device = this.deviceArray.filter((obj) => {
            return obj.did === deviceId;
          })[0];
          if (this.isMower(device) && data.data.params.siid === 2) {
            data.data.params.siid = 5;
          }
          // data.params.in = [];
        }
        if (command === 'customCommand') {
          try {
            data.data.params = JSON.parse(state.val);
            data.data.params.did = deviceId;
            if (state.val.includes && state.val.includes('piid') && !state.val.includes('aiid')) {
              data.data.method = 'set_properties';
            }
          } catch (error) {
            this.log.error(error);
            return;
          }
        }
        if (id.toString().indexOf('.map.maps.') !== -1 && id.endsWith('.mapName')) {
          const _parts = id.split('.');
          const _did = _parts[2];
          const _mapId = _parts[5];
          await this.extendObject(_did + '.map.maps.' + _mapId, {
            type: 'channel',
            common: {
              name: String(state.val),
            },
            native: {},
          });
          await this._syncCustomRoomCleaningMapName(_did, _mapId, String(state.val));
          return;
        }
        if (id.toString().indexOf('.cleanset') != -1) {
          const RoomIdx = id.lastIndexOf('.');
          const RoomOjct = id.substring(0, RoomIdx);
          //this.log.info(' ======> Changed:' + id + ' to ' + state.val);
          let RetRoomSettings;
          if (id.split('.')[5] === 'Update') {
            UpdateCleanset = state.val === true ? true : false;
          }
          if (id.split('.')[5] === 'Start-Clean') {
            const GetCleanChange = state.val;
            if (GetCleanChange) {
              try {
                const GetCleanRoomState = await this.getStatesAsync('*.cleanset.*.Cleaning');
                let GetRoomIdOb,
                  GetRoomId,
                  GetRepeatsOb,
                  GetRepeats,
                  GetSuctionLevelOb,
                  GetSuctionLevel,
                  GetWaterVolumeOb,
                  GetWaterVolume;
                let GetMultiId = 0;
                let ToGetString = '{"selects":[';
                for (const idx in GetCleanRoomState) {
                  if (GetCleanRoomState[idx].val == 1) {
                    ToGetString += GetMultiId === 0 ? '[' : ',[';
                    GetMultiId += 1;
                    const RIdx = idx.lastIndexOf('.');
                    const RPath = idx.substring(0, RIdx);
                    //start-clean[{"piid": 1,"value": 18},{"piid": 10,"value": "{\"selects\": [[3,1,3,2,1]]}"}]
                    //Room ID, Repeats, Suction Level, Water Volume, Multi Room Id
                    // Raum-ID = echte Segment-ID (native.roomId), NICHT RoomOrder - die traf den
                    // falschen Raum. Fallback: letztes Pfadsegment (= cleanset-Schluessel).
                    GetRoomIdOb = await this.getObjectAsync(RPath);
                    GetRoomId =
                      GetRoomIdOb && GetRoomIdOb.native && GetRoomIdOb.native.roomId != null
                        ? Number(GetRoomIdOb.native.roomId)
                        : parseInt(RPath.split('.').pop(), 10);
                    GetRepeatsOb = await this.getStateAsync(RPath + '.Repeat');
                    GetRepeats = GetRepeatsOb.val;
                    GetSuctionLevelOb = await this.getStateAsync(RPath + '.Level');
                    GetSuctionLevel = GetSuctionLevelOb ? GetSuctionLevelOb.val : 0;
                    GetWaterVolumeOb = await this.getStateAsync(RPath + '.WaterVolume');
                    GetWaterVolume = GetWaterVolumeOb ? GetWaterVolumeOb.val : 0;
                    // 5. Feld muss fest 1 sein, NICHT die laufende Nummer GetMultiId - sonst
                    // reinigt das Geraet (5th gen) nur den ersten ausgewaehlten Raum und
                    // ueberspringt den Rest stillschweigend (siehe HA device.py: "Sending
                    // index other than 1 breaks the operation of 5th gen devices").
                    ToGetString +=
                      GetRoomId +
                      ',' +
                      GetRepeats +
                      ',' +
                      GetSuctionLevel +
                      ',' +
                      GetWaterVolume +
                      ',' +
                      1 +
                      ']';
                  }
                }
                ToGetString += ']}';
                this.log.info('start-clean ' + ToGetString);
                if (CheckRCObject) {
                  data.data.params = {
                    did: deviceId,
                    siid: 4,
                    aiid: 2,
                    in: [1],
                  };
                  await this.requestClient({
                    method: 'post',
                    url: `https://${this.brand.domain}/dreame-iot-com-${this.brand.iotComPrefix}/device/sendCommand`,
                    headers: this.getHeaders(),
                    data: data,
                  })
                    .then(async (res) => {
                      if (res.data.code !== 0) {
                        this.log.error('Error setting device state');
                        this.log.error(JSON.stringify(res.data));
                        this.setStateAsync(id, false, true);
                        CheckSCObject = false;
                        return;
                      }
                      if (res.data.result && res.data.result.length > 0) {
                        res.data = res.data.result[0];
                      }
                      this.log.info(JSON.stringify(res.data));
                      if (!res.data.result) {
                        this.setStateAsync(id, false, true);
                        CheckSCObject = false;
                        return;
                      }
                      const result = res.data.result;
                      if (result.out) {
                        this.log.info(JSON.stringify(result.out));
                      }
                    })
                    .catch(async (error) => {
                      this.log.error(error);
                      error.response && this.log.error(JSON.stringify(error.response.data));
                    });
                }
                if (GetMultiId > 0) {
                  data.data.params = {
                    did: deviceId,
                    siid: 4,
                    aiid: 1,
                    in: [
                      {
                        piid: 1,
                        value: 18,
                      },
                      {
                        piid: 10,
                        value: ToGetString,
                      },
                    ],
                  };
                } else {
                  this.setStateAsync(id, false, true);
                  CheckSCObject = false;
                  return;
                }
              } catch (error) {
                this.log.error(error);
                this.setStateAsync(id, false, true);
                CheckSCObject = false;
                return;
              }
            }
            this.setStateAsync(id, false, true);
            CheckSCObject = false;
          }
          /*
					[{"piid": 4,"value": "{\"customeClean\":[[5,2,27,2,2,2]]}"}]
					Room ID: [X,2,27,2,2,2]
					Suction Level: [5,X,27,2,2,2] 0: Quiet, 1: Standard, 2: Strong, 3: Turbo
                    Water Volume: [5,2,X,2,2,2] 2: Low, 3: Medium, 4:High
                    Repeats: [5,2,27,X,2,2] 1,2,3
                    Cleaning Mode: [5,2,27,2,X,2] 0: Sweeping, 1: Mopping, 2: Sweeping and Mopping
					Route: [5,2,27,2,2,X] 1: Standard 2: Intensive 3:Deep
                    */
          if (id.split('.')[6] === 'Level') {
            try {
              RetRoomSettings = await this.UpdateRoomSettings(RoomOjct, 1, state.val);
              data.data.params = {
                did: deviceId,
                siid: 6,
                aiid: 2,
                in: [
                  {
                    piid: 4,
                    value: RetRoomSettings,
                  },
                ],
              };
            } catch (error) {
              this.log.error(error);
              return;
            }
          }
          if (id.split('.')[6] === 'WaterVolume') {
            try {
              RetRoomSettings = await this.UpdateRoomSettings(RoomOjct, 2, state.val);
              data.data.params = {
                did: deviceId,
                siid: 6,
                aiid: 2,
                in: [
                  {
                    piid: 4,
                    value: RetRoomSettings,
                  },
                ],
              };
            } catch (error) {
              this.log.error(error);
              return;
            }
          }
          if (id.split('.')[6] === 'Repeat') {
            try {
              RetRoomSettings = await this.UpdateRoomSettings(RoomOjct, 3, state.val);
              data.data.params = {
                did: deviceId,
                siid: 6,
                aiid: 2,
                in: [
                  {
                    piid: 4,
                    value: RetRoomSettings,
                  },
                ],
              };
            } catch (error) {
              this.log.error(error);
              return;
            }
          }
          if (id.split('.')[6] === 'CleaningMode') {
            try {
              RetRoomSettings = await this.UpdateRoomSettings(RoomOjct, 4, state.val);
              data.data.params = {
                did: deviceId,
                siid: 6,
                aiid: 2,
                in: [
                  {
                    piid: 4,
                    value: RetRoomSettings,
                  },
                ],
              };
            } catch (error) {
              this.log.error(error);
              return;
            }
          }
          if (id.split('.')[6] === 'Route') {
            try {
              RetRoomSettings = await this.UpdateRoomSettings(RoomOjct, 5, state.val);
              data.data.params = {
                did: deviceId,
                siid: 6,
                aiid: 2,
                in: [
                  {
                    piid: 4,
                    value: RetRoomSettings,
                  },
                ],
              };
            } catch (error) {
              this.log.error(error);
              return;
            }
          }
        }

        // Guard gegen sinnlose Round-Trips: erreicht ein beschreibbarer State diesen
        // generischen Sende-Pfad, ohne dass einer der Branches oben eine echte Payload
        // gebaut hat (kein native.piid/aiid, kein customCommand, keine Raum-Einstellung),
        // bleibt method='action' mit leerem params:{}. Das Geraet weist so einen Befehl
        // nach ~8s mit code:80001 ab -> log.error("Error setting device state"). Trifft
        // z.B. remote.cleaning-sequence.order/.active (role:json bzw. indicator, native:{},
        // vom .apply-Handler bzw. Adapter selbst genutzt, nie als Aktion gedacht).
        if (
          data.data.method === 'action' &&
          (!data.data.params || Object.keys(data.data.params).length === 0)
        ) {
          this.log.debug(`No actionable payload for ${id}, skipping device command`);
          return;
        }

        this.log.info(`Send: ${JSON.stringify(data)} to ${deviceId}`);

        await this.requestClient({
          method: 'post',
          url: `https://${this.brand.domain}/dreame-iot-com-${this.brand.iotComPrefix}/device/sendCommand`,
          headers: this.getHeaders(),
          data: data,
        })
          .then(async (res) => {
            if (res.data.code !== 0) {
              this.log.error('Error setting device state');
              this.log.error(JSON.stringify(res.data));
              return;
            }
            if (res.data.result && res.data.result.length > 0) {
              res.data = res.data.result[0];
            }
            this.log.info(JSON.stringify(res.data));
            if (!res.data.result) {
              return;
            }
            const result = res.data.result;
            if (result.out) {
              const path = this.specActionsToIdDict[result.did][result.siid + '-' + result.aiid];
              this.log.debug(path);
              const stateObject = await this.getObjectAsync(path);
              if (stateObject && stateObject.native.out) {
                const out = stateObject.native.out;
                for (const outItem of out) {
                  const index = out.indexOf(outItem);
                  const outPath = this.specPropsToIdDict[result.did][result.siid + '-' + outItem];
                  // await this.setState(outPath, result.out[index], true);
                  this.json2iob.parse(outPath, result.out[index]);
                  this.log.info('Set ' + outPath + ' to ' + result.out[index]);
                }
              } else {
                this.log.info(JSON.stringify(result.out));
              }
            }
          })
          .catch(async (error) => {
            this.log.error(error);
            error.response && this.log.error(JSON.stringify(error.response.data));
          });

        this.refreshTimeout = this.setTimeout(async () => {
          this.log.info('Update devices');
          await this.updateDevicesViaSpec();
        }, 10 * 1000);
      }
    }
  }
}
// Karten-Methoden dieses Forks an die Klasse heften. Muss NACH der Klassendefinition
// stehen und VOR der ersten Erzeugung einer Instanz.
mapController.einhaengen(Dreame);

if (require.main !== module) {
  // Export the constructor in compact mode
  /**
   * @param {Partial<utils.AdapterOptions>} [options={}]
   */
  module.exports = (options) => new Dreame(options);
} else {
  // otherwise start the instance directly
  new Dreame();
}
