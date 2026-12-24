'use strict';
const { LogLevel } = require('./logger');
const { findDeviceOsDirectory } = require('./util');
const { DeviceLogLevel, encodeDeviceLogFilter } = require('./device-log');
const { description: PACKAGE_DESCRIPTION } = require('../package.json');

const convict = require('convict');
const parseArgs = require('minimist');
const substitute = require('shellsubstitute');
const glob = require('glob');

const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIG_FILE_SUFFIX = '.config.json';
const DEFAULT_TEST_DIR = 'user/tests/integration'; // Relative to the Device OS directory

let detectedDeviceOsDir = null;

/**
 * Application name.
 */
const APP_NAME = path.basename(process.argv[1]);

/**
 * Run mode.
 */
const RunMode = {
	NORMAL: 'normal',
	DRY_RUN: 'dry-run',
	BUILD: 'build',
	LIST_TESTS: 'list-tests',
	LIST_FIXTURES: 'list-fixtures',
	LIST_TAGS: 'list-tags',
	COMBINE_REPORTS: 'combine-reports',
	SHOW_VERSION: 'show-version',
	SHOW_USAGE: 'show-usage'
};

/**
 * Output format.
 */
const OutputFormat = {
	TEXT: 'text',
	JSON: 'json'
};

/**
 * Device log mode.
 */
const DeviceLogMode = {
	OFF: 'off',
	ALWAYS: 'always',
	RETRY: 'retry'
};

convict.addFormat({
	name: 'object-array',
	validate: (array, schema) => {
		if (!Array.isArray(array)) {
			throw new Error('Expected an array');
		}
		array.forEach(elem => {
			convict(schema.elements).load(elem).validate({ allowed: 'strict' });
		});
	}
});

convict.addFormat({
	name: 'string-array',
	validate: (array) => {
		if (!Array.isArray(array) || !array.every(elem => typeof elem === 'string')) {
			throw new Error('Expected an array of strings');
		}
	}
});

convict.addFormat({
	name: 'file',
	validate: file => {
		if (file) {
			file = substitute(file, process.env);
			if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
				throw new Error('Unable to open file');
			}
		}
	}
});

convict.addFormat({
	name: 'directory',
	validate: dir => {
		if (dir) {
			dir = substitute(dir, process.env);
			if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
				throw new Error('Unable to open directory');
			}
		}
	}
});

/**
 * Runner configuration.
 */
// TODO: Don't use the config object as a singleton
const config = convict({
	devices: {
		doc: 'Device pool',
		format: 'string-array',
		default: []
	},
	platforms: {
		doc: 'Enabled platforms',
		format: 'string-array',
		default: []
	},
	fixtures: {
		doc: 'Device fixtures',
		format: 'object-array',
		default: [],
		elements: {
			name: {
				doc: 'Fixture name',
				format: String,
				default: ''
			},
			devices: {
				doc: 'Devices',
				format: 'string-array',
				default: []
			}
		}
	},
	api: {
		url: {
			doc: 'API URL',
			format: String,
			default: 'https://api.particle.io',
			env: 'API_URL'
		},
		user: {
			doc: 'API username',
			format: String,
			default: '',
			env: 'API_USER'
		},
		password: {
			doc: 'API password',
			format: String,
			default: '',
			sensitive: true,
			env: 'API_PASSWORD'
		},
		token: {
			doc: 'API token',
			format: String,
			default: '',
			sensitive: true,
			env: 'API_TOKEN'
		},
		tokenDuration: {
			doc: 'API token duration',
			format: String,
			default: '2 hours'
		}
	},
	// The remaining parameters are typically provided via the command line
	filters: {
		doc: 'Test filters',
		format: 'string-array',
		default: []
	},
	patterns: {
		doc: 'Test name patterns',
		format: 'string-array',
		default: []
	},
	deviceOsDir: {
		doc: 'Device OS directory',
		format: 'directory',
		default: ''
	},
	testDir: {
		doc: 'Test files directory',
		format: 'directory',
		default: ''
	},
	binaryDir: {
		doc: 'Firmware binaries directory',
		format: 'directory',
		default: ''
	},
	elfDirs: {
		doc: 'Directories with firmware ELF files used to symbolicate panic info',
		format: 'string-array',
		default: []
	},
	targetDir: {
		doc: 'Target directory',
		format: String,
		default: ''
	},
	reportFile: {
		doc: 'Target report file',
		format: String,
		default: ''
	},
	reportFiles: {
		doc: 'Source report files',
		format: 'string-array',
		default: []
	},
	outputFormat: {
		doc: 'Output format',
		format: Object.values(OutputFormat),
		default: OutputFormat.TEXT
	},
	logLevel: {
		doc: 'Logging level',
		format: Object.values(LogLevel),
		default: LogLevel.WARN,
		env: 'LOG_LEVEL'
	},
	verbose: {
		doc: 'Enable verbose logging',
		format: Boolean,
		default: false
	},
	runMode: {
		doc: 'Run mode',
		format: Object.values(RunMode),
		default: RunMode.NORMAL
	},
	noFlash: {
		doc: 'Do not flash firmware binaries',
		format: Boolean,
		default: false
	},
	suiteRetries: {
		doc: 'Default number of retries for a failed test suite',
		format: 'nat',
		default: 0
	},
	deviceLog: {
		doc: 'When to collect device logs and print them for failed tests',
		format: Object.values(DeviceLogMode),
		default: DeviceLogMode.OFF
	},
	deviceLogLevel: {
		doc: 'Default logging level of the device logs',
		format: Object.keys(DeviceLogLevel),
		default: 'all'
	},
	deviceLogFilter: {
		doc: 'Category filters of the device logs',
		format: encodeDeviceLogFilter,
		default: ''
	},
	deviceLogBufferSize: {
		doc: 'Size of the device log buffer in KB. If 0, the default size for the platform is used',
		format: 'nat',
		default: 0
	},
	deviceLogDir: {
		doc: 'Directory to which the device logs are saved',
		format: String,
		default: ''
	},
	network: {
		doc: 'Force use of a specific network interface',
		format: String,
		default: ''
	},
	uhubctl: {
		doc: 'Enable use of uhubctl to power cycle devices',
		format: Boolean,
		default: false
	},
	openocdReset: {
		doc: 'Enable use of OpenOCD + hardware debugger to reset devices that fail to open on USB',
		format: Boolean,
		default: false
	},
	openocdAdapterSerial: {
		doc: 'Debugger serial number to use when searching for devices to reset via OpenOCD',
		format: String,
		default: '',
		env: 'DEVICE_OS_TEST_RUNNER_ADAPTER_SERIAL'
	},
	openocdAdapterMapFile: {
		doc: 'Path to a JSON file containing map of { DeviceId: DebuggerSerial }',
		format: String,
		default: '',
		env: 'DEVICE_OS_TEST_RUNNER_ADAPTER_MAP'
	},
	openocdAdapterMap: {
		doc: 'Object mapping { DeviceId: DebuggerSerial }',
		format: Object,
		default: {},
	}
});

function showUsage() {
	console.log(`\
${PACKAGE_DESCRIPTION}

Usage: ${APP_NAME} <command> [options...]

Commands:

run [--test-dir=DIR] [--device-os-dir=DIR] [--binary-dir=DIR] [--report-file=FILE] [--dry] [--suite-retries=N] [--device-log=MODE] [filters...]
    Run tests.

list [--fixtures|--tags] [--json] [filters...]
    List tests.

build [--test-dir=DIR] [--device-os-dir=DIR] [--target-dir=DIR] [filters...]
    Build application binaries.

report [--combine] <files...>
    Process report files.

Options:

-c FILE, --config-file=FILE
    Specify the configuration file.

--test-dir=DIR
    Specify the test directory.

--device-os-dir=DIR
    Specify the Device OS directory.

--binary-dir=DIR
    Specify the directory containing application binaries.

--target-dir=DIR
    Specify the target directory.

--fixtures
    List all fixtures.

--tags
    List all known tags.

--json
    Use JSON as the output format.

-r FILE, --report-file=FILE
    Generate a report in the JSON format and save it to the file.

--combine
    Generate a combined report.

--dry
    Verify the configuration and skip all tests.

--suite-retries=N
    Retry a failed suite up to N additional times.

--device-log=MODE
    Collect device logs while the tests are running and print them for failed tests ("always", "retry").
    With "retry", logs are only collected when a failed suite is retried. Disabled by default.

--device-log-level=LEVEL
    Specify the default logging level for the device logs ("all", "trace", "info", "warn", "error", "panic", "none").
    All messages are logged by default.

--device-log-filter=CATEGORY=LEVEL[,CATEGORY=LEVEL...]
    Specify logging levels for individual categories.

--device-log-buffer-size=SIZE
    Specify the size of the buffer in which devices keep their logs until they are read, in KB.
    The default size is 8 KB on Gen 3 and 256 KB on Gen 4.

--device-log-dir=DIR
    Save the device logs of all tests, passed or failed, to the directory. A separate file is created for each suite,
    attempt and device.

--network=NETWORK
	Force usage of a specific network interface ("wifi", "ethernet", "cellular")

--uhubctl
	Enable use of uhubctl to power cycle devices

--openocd-reset
	Enable use of Openocd + hardware debugger to reset devices that fail to open on USB

--openocd-adapter-serial
	Debugger serial number to use when searching for devices to reset via OpenOCD

--openocd-adapter-map <file>
	Path to file containing JSON object describing Particle Device ID to Debugger serial mapping

-v, --verbose
    Enable verbose logging.

--version
    Show the version number.

-h, --help
    Show this message.

Examples:

${APP_NAME} run
    Run all tests.

${APP_NAME} run communication/events
    Run tests in the specified directory.

${APP_NAME} run photon p1
    Run tests tagged with the specified tags.`);
}

function loadCliProfile() {
	let profileName = 'particle';
	// Get the name of the active profile from ~/.particle/profile.json
	let profileFile = `${os.homedir()}/.particle/profile.json`;
	if (fs.existsSync(profileFile)) {
		const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
		if (profile.name) {
			profileName = profile.name;
		}
	}
	profileFile = `${os.homedir()}/.particle/${profileName}.config.json`;
	if (fs.existsSync(profileFile)) {
		const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
		if (profile.access_token) {
			config.set('api.token', profile.access_token);
			if (profile.apiUrl) {
				config.set('api.url', profile.apiUrl);
			}
			return true;
		}
	}
	return false;
}

// TODO: Describe command-specific arguments separately
function parseCmdLine() {
	return parseArgs(process.argv.slice(2), {
		string: ['_', 'grep', 'config-file', 'test-dir', 'binary-dir', 'elf-dir', 'device-os-dir', 'target-dir', 'report-file', 'network', 'suite-retries', 'device-log', 'device-log-level', 'device-log-filter', 'device-log-buffer-size', 'device-log-dir', 'openocd-adapter-serial', 'openocd-adapter-map'],
		boolean: ['build', 'dry', 'fixtures', 'tags', 'combine', 'version', 'help', 'json', 'verbose', 'flash', 'uhubctl', 'openocd-reset'],
		default: {
			'flash': true
		},
		alias: {
			'grep': 'g',
			'config-file': 'c',
			'report-file': 'r',
			'verbose': 'v',
			'help': 'h'
		},
		unknown: arg => {
			if (arg.startsWith('-')) {
				throw new RangeError(`Unknown argument: ${arg}`);
			}
		}
	});
}

// This function combines all parameters into the global config object:
// - Parameters passed via the command line take precedence.
// - If the Device OS directory is not specified, try to determine it based on the current directory.
// - If possible, deduce other missing paths from the Device OS directory, otherwise, default them to
//   the current directory or fail.
function updateConfig(args) {
	// Run mode
	let runMode = null;
	const cmd = args['_'].shift();
	switch (cmd) {
		case 'run': {
			if (args['dry']) {
				runMode = RunMode.DRY_RUN;
			} else {
				runMode = RunMode.NORMAL;
			}
			const filters = args['_'];
			if (filters.length) {
				config.set('filters', filters);
			}
			let patterns = args['grep'];
			if (patterns) {
				if (!Array.isArray(patterns)) {
					patterns = [patterns];
				}
				config.set('patterns', patterns);
			}
			break;
		}
		case 'list': {
			if (args['fixtures']) {
				runMode = RunMode.LIST_FIXTURES;
			} else if (args['tags']) {
				runMode = RunMode.LIST_TAGS;
			} else {
				runMode = RunMode.LIST_TESTS;
			}
			const filters = args['_'];
			if (filters.length) {
				config.set('filters', filters);
			}
			break;
		}
		case 'build': {
			runMode = RunMode.BUILD;
			const filters = args['_'];
			if (filters.length) {
				config.set('filters', filters);
			}
			break;
		}
		case 'report': {
			runMode = RunMode.COMBINE_REPORTS;
			const files = args['_'];
			if (files.length) {
				config.set('reportFiles', files);
			}
			break;
		}
		default: {
			throw new Error(`Unknown command: ${cmd}`);
		}
	}
	config.set('runMode', runMode);
	// Device OS directory
	let deviceOsDir = args['device-os-dir'];
	if (deviceOsDir) {
		config.set('deviceOsDir', deviceOsDir);
	} else {
		deviceOsDir = config.get('deviceOsDir');
		if (!deviceOsDir) {
			deviceOsDir = detectedDeviceOsDir;
			if (deviceOsDir) {
				config.set('deviceOsDir', deviceOsDir);
			}
		}
	}
	// Test directory
	let testDir = args['test-dir'];
	if (testDir) {
		config.set('testDir', testDir);
	} else {
		testDir = config.get('testDir');
		if (!testDir) {
			if (deviceOsDir) {
				testDir = path.join(deviceOsDir, DEFAULT_TEST_DIR);
			} else {
				throw new Error('Test directory is not specified');
			}
			config.set('testDir', testDir);
		}
	}
	// Target directory
	const targetDir = args['target-dir'];
	if (targetDir) {
		config.set('targetDir', targetDir);
	}
	// Binaries directory
	const binaryDir = args['binary-dir'];
	if (binaryDir) {
		config.set('binaryDir', binaryDir);
	}

	const elfDirs = args['elf-dir'] || [];
	const elfDirList = Array.isArray(elfDirs) ? elfDirs : [elfDirs];
	config.set('elfDirs', elfDirList.filter((d) => d).map((d) => path.resolve(d)));
	// Target report file
	const reportFile = args['report-file'];
	if (reportFile) {
		config.set('reportFile', reportFile);
	}
	// Output format
	if (args['json']) {
		config.set('outputFormat', OutputFormat.JSON);
	}
	// Logging level
	if (args['verbose']) {
		config.set('logLevel', LogLevel.VERBOSE);
		config.set('verbose', true);
	}
	// Whether to build and flash firmware binaries
	config.set('noFlash', !args['flash']);
	if (args['suite-retries'] !== undefined) {
		config.set('suiteRetries', Number(args['suite-retries']));
	}
	if (args['device-log'] !== undefined) {
		config.set('deviceLog', args['device-log']);
	}
	const deviceLogArgs = ['device-log-level', 'device-log-filter', 'device-log-buffer-size', 'device-log-dir'].filter(name => args[name] !== undefined);
	if (deviceLogArgs.length) {
		if (config.get('deviceLog') === DeviceLogMode.OFF) {
			throw new Error(`--${deviceLogArgs[0]} requires --device-log`);
		}
		if (args['device-log-level'] !== undefined) {
			config.set('deviceLogLevel', args['device-log-level']);
		}
		if (args['device-log-filter'] !== undefined) {
			config.set('deviceLogFilter', [args['device-log-filter']].flat().join(','));
		}
		if (args['device-log-buffer-size'] !== undefined) {
			config.set('deviceLogBufferSize', Number(args['device-log-buffer-size'] || NaN));
		}
		if (args['device-log-dir'] !== undefined) {
			if (!args['device-log-dir']) {
				throw new Error('--device-log-dir requires a directory');
			}
			config.set('deviceLogDir', args['device-log-dir']);
		}
	}

	// Forces usage of a specific network
	const network = args['network'];
	if (network) {
		config.set('network', network);
	}

	if (args['uhubctl']) {
		config.set('uhubctl', true);
	}

	if (args['openocd-adapter-serial'] !== undefined) {
		config.set('openocdAdapterSerial', args['openocd-adapter-serial']);
	}

	if (args['openocd-adapter-map'] !== undefined) {
		config.set('openocdAdapterMapFile', args['openocd-adapter-map']);
	}

	if (args['openocd-reset']) {
		config.set('openocdReset', true);
	}
}

function loadConfigFiles(args) {
	let files = args['config-file'];
	if (!files) {
		let dir = args['test-dir'];
		if (!dir) {
			dir = args['device-os-dir'] || detectedDeviceOsDir;
			if (dir) {
				dir = path.join(dir, DEFAULT_TEST_DIR);
			} else {
				dir = process.cwd();
			}
		}
		files = glob.sync('*' + CONFIG_FILE_SUFFIX, {
			cwd: dir,
			nodir: true,
			absolute: true
		});
		files.sort();
	}
	config.loadFile(files);
}

function loadAdapterMap() {
	const mapFile = config.get('openocdAdapterMapFile');
	// Only read when used, so a stale env var does not break runs without OpenOCD reset
	if (!mapFile || !config.get('openocdReset')) {
		return;
	}
	let map;
	try {
		map = JSON.parse(fs.readFileSync(substitute(mapFile, process.env), 'utf8'));
	} catch (err) {
		throw new Error(`Invalid --openocd-adapter-map path/file: ${err.message}`);
	}
	if (!map || typeof map !== 'object' || Array.isArray(map)) {
		throw new Error(`Invalid --openocd-adapter-map file ${mapFile}: expected a JSON object`);
	}
	config.set('openocdAdapterMap', map);
}

/**
 * Load runner configuration.
 */
async function initConfig() {
	// Parse command line arguments
	const args = parseCmdLine();
	if (args['version']) {
		config.set('runMode', RunMode.SHOW_VERSION);
	} else if (args['help'] || !args['_'].length) {
		config.set('runMode', RunMode.SHOW_USAGE);
	} else {
		// Try to find Device OS directory
		detectedDeviceOsDir = await findDeviceOsDirectory();
		// Load configuration files
		loadConfigFiles(args);
		// Apply command line arguments
		updateConfig(args);
		// Call after updateConfig to ensure env var and command line params are set if present
		loadAdapterMap();
		// Load API credentials from the CLI's profile if necessary
		if ((!config.get('api.user') || !config.get('api.password')) && !config.get('api.token') && !loadCliProfile()) {
			throw new Error('Missing credentials for the Particle Cloud API');
		}
	}
	config.validate({ allowed: 'strict' });
	return config;
}

module.exports = {
	APP_NAME,
	RunMode,
	OutputFormat,
	DeviceLogMode,
	config,
	showUsage,
	initConfig
};
