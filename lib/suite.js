'use strict';
const { TestResult, formatPanicInfo } = require('./device');
const { PanicResolver } = require('./panic_resolver');
const { DeviceLogFile } = require('./device-log');
const { delay } = require('./util');

const glob = require('glob');

const fs = require('fs');
const path = require('path');

const DEVICE_LOG_READ_TIMEOUT = 10000;

class DeviceLog {
	constructor({ name, log }) {
		this._name = name;
		this._log = log;
	}

	error(...args) {
		this._log.error(this._name + ':', ...args);
	}

	warn(...args) {
		this._log.warn(this._name + ':', ...args);
	}

	info(...args) {
		this._log.info(this._name + ':', ...args);
	}

	verbose(...args) {
		this._log.verbose(this._name + ':', ...args);
	}

	debug(...args) {
		this._log.debug(this._name + ':', ...args);
	}

	silly(...args) {
		this._log.silly(this._name + ':', ...args);
	}
}

class DeviceTestError extends Error {
	constructor(msg) {
		super(msg);
		this.name = this.constructor.name;
	}
}

/**
 * Wrapper class for a Mocha suite.
 */
class PlatformSuite {
	constructor({ suite, log }) {
		this._log = log; // Logger instance
		this._suite = suite; // Test suite
		this._ctx = null; // Runner context
		this._onDeviceReset = this._onDeviceReset.bind(this);
	}

	async init(ctx) {
		this._ctx = ctx.particle;
		this._panicResolver = new PanicResolver({
			log: this._log,
			deviceOsDir: this._ctx.deviceOsDir,
			binaryDir: this._ctx.binaryDir,
			elfDirs: this._ctx.elfDirs
		});
		// Initialize devices under test
		await this._initDevices();
		if (!this._ctx.dryRun) {
			this._initDeviceLogFiles();
			// Consume a panic record left over on the device before this suite started - e.g.
			// from the previous suite or a flashing step. The record is discarded: any panic
			// observed from now on is caused by this suite and attributed to the test that
			// observes it. This is done before flashing, as flashing itself can trigger a
			// panic on the device
			for (const dev of this._ctx.devices) {
				dev.setPanicResolver(this._panicResolver);
				const stalePanic = await dev.fetchAndClearPanicInfo().catch(e => {
					this._deviceLog(dev).debug(`Failed to check for a leftover panic record: ${e.message}`);
					return null;
				});
				if (stalePanic) {
					this._deviceLog(dev).warn(`Panic recorded before suite start: ${formatPanicInfo(stalePanic)}`);
				}
				if (dev.takeRecoveryResets()) {
					this._deviceLog(dev).warn('Device was reset by USB recovery before the suite started');
				}
			}
			if (!this._ctx.noFlash) {
				// Build and flash application binaries
				await this._flashApps();
			}
			// Add device tests to the suite
			await this._updateTests();
		} else {
			ctx.skip();
		}
	}

	async shutdown() {
		if (this._ctx) {
			const recoveryErr = await this._shutdownDevices();
			this._ctx.apiClient.resetTestDevices(); // FIXME
			this._ctx = null;
			if (recoveryErr) {
				throw recoveryErr;
			}
		}
	}

	_testDevices(test) {
		if (!this._ctx) {
			return [];
		}
		const devs = test.particle && test.particle.devices;
		return (devs && devs.length ? devs : this._ctx.devices) || [];
	}

	// Takes the USB recovery reset counts of all devices of the test and returns an error
	// naming the devices that were reset, or null if none were
	takeRecoveryResetsError(test, when = 'during the test') {
		const reset = this._testDevices(test).filter(dev => dev.takeRecoveryResets());
		if (!reset.length) {
			return null;
		}
		const msg = `Device was reset by USB recovery ${when}`;
		for (const dev of reset) {
			this._deviceLog(dev).error(msg);
		}
		return new Error(reset.length > 1 ? `${msg}: ${reset.map(dev => dev.id).join(', ')}` : msg);
	}

	// Makes a JavaScript test fail if a device was reset by USB recovery while the test body ran.
	// Tests that take a done callback are left as is
	wrapTestFn(test) {
		const fn = test.fn;
		if (!fn || fn.length) {
			return;
		}
		const suite = this;
		test.fn = function testWithRecoveryCheck() {
			const runnable = (this && this.test) || test;
			const takeResets = () => (runnable.timedOut || runnable.state ? null : suite.takeRecoveryResetsError(runnable));
			const check = (v) => {
				const err = takeResets();
				if (err) {
					throw err;
				}
				return v;
			};
			const discard = (err) => {
				takeResets();
				throw err;
			};
			let r;
			try {
				r = fn.call(this);
			} catch (err) {
				discard(err);
			}
			if (r && typeof r.then === 'function') {
				return r.then(check, discard);
			}
			return check(r);
		};
	}

	async runTest(test) {
		const devs = test.particle.devices;
		// A panic that happened since the previous test - during a JavaScript test body, a
		// device test, or between tests - only left the retained panic record behind; the
		// record is checked here, before the next test starts, so the panic is captured no
		// matter where it happened
		let panicErr = null;
		for (const dev of this._testDevices(test)) {
			const err = await dev.checkPanicAfterTest().catch(e => {
				this._deviceLog(dev).debug(`Panic check failed: ${e.message}`);
				return null;
			});
			panicErr = panicErr || err;
		}
		if (panicErr) {
			this.takeRecoveryResetsError(test);
			throw panicErr;
		}
		const tests = test.parent.tests || [];
		const prevTest = tests[tests.indexOf(test) - 1];
		if (prevTest && prevTest.state === 'failed') {
			for (const dev of this._testDevices(test)) {
				if (dev.takeRecoveryResets()) {
					this._deviceLog(dev).warn('Device was reset by USB recovery during the previous, failed test');
				}
			}
		}
		const recoveryErr = this.takeRecoveryResetsError(test, prevTest ? 'since the previous test' : 'before the first test');
		if (recoveryErr) {
			throw recoveryErr;
		}
		await Promise.all(this._testDevices(test).map(dev => dev.startTestLog({ timeout: DEVICE_LOG_READ_TIMEOUT })));
		this._markDeviceLogFiles(this._testDevices(test), `test started: ${this._testLogName(test)}`);
		if (!devs || !devs.length) {
			// This is a standalone JavaScript test
			this._startDeviceLogPolling(test);
			return;
		}
		this._ctx.apiClient.setTestDevices(this._ctx.devices); // FIXME
		const activeDevs = new Map();
		try {
			// Mark all target devices as active
			for (const dev of devs) {
				activeDevs.set(dev.id, dev);
			}
			// Initialize test suite on each device
			test.particle.suiteInitDuration = 0;
			if (!test.parent.particle.suiteInitialized) {
				for (const dev of devs) {
					this._deviceLog(dev).verbose('Initializing device test suite');
					// Clear the application backup RAM when initializing the test suite for the first time
					const param = {
						...test.parent.particle,
						clearBackupMemory: !test.parent.particle.backupMemoryCleared,
						deviceLog: this._ctx.deviceLog
					};
					const t1 = Date.now();
					await dev.initSuite(param);
					test.particle.suiteInitDuration += Date.now() - t1;
				}
				test.parent.particle.backupMemoryCleared = true;
				test.parent.particle.suiteInitialized = true;
			}
			// Start the test on each device
			const testName = test.particle.deviceTestName;
			for (const dev of devs) {
				this._deviceLog(dev).verbose(`Running device test: ${testName}`);
				await dev.startTest(testName);
			}
			// Wait until the test completes
			const ps = devs.map(async (dev) => {
				const r = await dev.waitTest({ timeout: this._suite.timeout() });
				activeDevs.delete(dev.id);
				dev.mailBox = r.mailBox;
				if (r.panicInfoText) {
					test.particle.data = { ...test.particle.data, panic: r.panicInfo || r.panicInfoText };
				}
				if (r.result === TestResult.PASSED) {
					this._deviceLog(dev).verbose('Device test passed');
				} else if (r.result === TestResult.SKIPPED) {
					this._deviceLog(dev).verbose('Device test skipped');
					test.skip();
				} else {
					const msg = r.log || 'Device test failed';
					this._deviceLog(dev).error(msg);
					throw new DeviceTestError(msg);
				}
			});
			await Promise.all(ps);
			this._startDeviceLogPolling(test);
		} catch (e) {
			if (!(e instanceof DeviceTestError)) {
				this._log.error(e.message);
				test.parent.particle.suiteInitialized = false;
			}
			if (activeDevs.size) {
				// When one of the devices running a fixture-based test fails, there's no guarantee that all other
				// devices will finish running their tests in a timely manner. As a workaround, we reset them
				await delay(1000);
				const ps = Array.from(activeDevs.values()).map(async (dev) => {
					await dev.readDeviceLog({ timeout: DEVICE_LOG_READ_TIMEOUT, all: true });
					dev.stopDeviceLog();
					this._deviceLog(dev).warn('Resetting device');
					return dev.reset().catch(e => {
						this._deviceLog(dev).warn(`Error while resetting device: ${e.message}`);
					}).finally(() => {
						// The test has failed already
						dev.takeRecoveryResets();
					});
				});
				await Promise.all(ps);
				test.parent.particle.suiteInitialized = false;
			}
			throw e;
		}
	}

	// Prints the logs of the devices if the test has failed. If the logs are saved to files, they are read after every test
	async finishTest(test) {
		const devs = this._testDevices(test);
		for (const dev of devs) {
			dev.stopDeviceLogPolling();
		}
		const failed = test.state === 'failed';
		if (!this._ctx || !this._ctx.deviceLog || !(failed || this._ctx.deviceLogDir)) {
			return;
		}
		await Promise.all(devs.map(dev => dev.readDeviceLog({ timeout: DEVICE_LOG_READ_TIMEOUT, all: true })));
		const result = (test.state === 'pending') ? 'skipped' : test.state;
		const error = (failed && test.err) ? `\n${test.err.message}` : '';
		this._markDeviceLogFiles(devs, `test ${result}: ${this._testLogName(test)}${error}`);
		if (!failed) {
			return;
		}
		for (const dev of devs) {
			const log = dev.takeDeviceLog().trim();
			if (log) {
				this._deviceLog(dev).warn(`Device log:\n${log}`);
			} else if (dev.deviceLogAvailable) {
				this._deviceLog(dev).warn('Device log is empty');
			}
		}
	}

	_initDeviceLogFiles() {
		const { deviceLogDir, attempt, devices, fixtures } = this._ctx;
		if (!deviceLogDir) {
			return;
		}
		const suiteDir = path.dirname(this._suite.particle.file);
		for (const dev of devices) {
			const name = (dev.name || dev.id).replace(/[^\w.-]/g, '_');
			const file = path.resolve(deviceLogDir, suiteDir, `attempt-${attempt}_${name}.log`);
			this._deviceLog(dev).verbose(`Saving device log to ${file}`);
			dev.setDeviceLogFile(new DeviceLogFile({ file, log: this._log }));
			const fixture = fixtures.get(dev.id);
			dev.markDeviceLogFile(`suite started: ${suiteDir}, attempt ${attempt}, ${dev.platform.name}, ${dev.displayName}` +
				(fixture ? `, fixture ${fixture.name}` : ''));
		}
	}

	_markDeviceLogFiles(devs, text) {
		if (this._ctx.deviceLogDir) {
			for (const dev of devs) {
				dev.markDeviceLogFile(text);
			}
		}
	}

	_testLogName(test) {
		const title = (test.particle && test.particle.originalTitle) || test.title;
		return test.parent && test.parent.title ? `${title} (${test.parent.title})` : title;
	}

	_startDeviceLogPolling(test) {
		for (const dev of this._testDevices(test)) {
			dev.startDeviceLogPolling();
		}
	}

	async _updateTests() {
		const tests = [];
		for (const dev of this._ctx.devices) {
			this._deviceLog(dev).verbose('Getting device tests');
			const testNames = await dev.getTests();
			tests.push({
				device: dev,
				tests: testNames
			});
		}
		this._ctx.addDeviceTests(this._suite, tests);
	}

	async _flashAppForPlatform(platform) {
		const particle = this._suite.particle;
		const suiteDir = path.dirname(particle.file);
		const apps = new Map();
		// Find precompiled binaries
		if (this._ctx.binaryDir) {
			const files = glob.sync('**/*.bin', {
				cwd: path.join(this._ctx.binaryDir, platform.name, suiteDir),
				nodir: true,
				absolute: true
			});
			files.forEach(file => {
				const appName = path.basename(file, '.bin');
				apps.set(appName, { path: file, build: false });
			});
		}
		// Find application sources
		const appDirs = this._ctx.builder.findApps(suiteDir);
		for (const appDir of appDirs) {
			const appName = path.basename(appDir);
			if (!apps.has(appName)) {
				apps.set(appName, { path: appDir, build: true });
			}
		}
		// Determine which application should be flashed to which device
		const devApps = [];
		const defaultAppName = path.basename(suiteDir);
		for (const dev of this._ctx.devices) {
			let appName = null;
			const fixture = this._ctx.fixtures.get(dev.id);
			if (fixture) {
				if (fixture.app) {
					appName = fixture.app;
				} else if (apps.has(fixture.name)) {
					appName = fixture.name;
				}
			} else if (apps.size === 1) {
				appName = apps.keys().next().value;
			}
			if (!appName) {
				appName = defaultAppName;
			}
			const app = apps.get(appName);
			if (!app) {
				throw new Error(`Application not found: ${appName}`);
			}
			if (dev.platform.id === platform.id) {
				devApps.push({ dev, app });
			}
		}
		// Build applications
		for (const devApp of devApps) {
			const app = devApp.app;
			if (app.build) {
				this._log.verbose(`Building application for ${platform.name}: ${app.path}`);
				app.path = await this._ctx.builder.buildApp({ appDir: app.path, platform });
				app.build = false;
			}
		}
		// Flash applications
		let error = null;
		const ps = devApps.map(async ({ dev, app }) => {
			try {
				const fileName = path.basename(app.path);
				this._deviceLog(dev).verbose(`Flashing application: ${fileName}`);
				await dev.flash(app.path);
				dev.setTestAppBinFile(app.path);
				// The sibling ELF carries the DWARF info for the app that was just flashed
				const elfPath = app.path.replace(/\.bin$/, '.elf');
				if (this._panicResolver && fs.existsSync(elfPath)) {
					this._panicResolver.addElf(elfPath);
				}
			} catch (err) {
				this._deviceLog(dev).error(`Error while flashing application: ${err.message}`);
				if (!error) {
					error = err;
				}
			}
		});
		await Promise.all(ps);
		if (error) {
			// Reset all devices
			const ps = this._ctx.devices.map(dev => {
				this._deviceLog(dev).warn('Resetting device');
				return dev.reset().catch(e => {
					this._deviceLog(dev).warn(`Error while resetting device: ${e.message}`);
				});
			});
			await Promise.all(ps);
			throw error;
		}
	}

	async _flashApps() {
		const particle = this._suite.particle;
		if (!particle.platform.mixed) {
			return this._flashAppForPlatform(particle.platform);
		} else {
			for (const platform of particle.platform.platforms) {
				await this._flashAppForPlatform(platform);
			}
		}
	}

	async _initDevices() {
		this._ctx.devices = [];
		this._ctx.fixtures = new Map();
		const particle = this._suite.particle;
		const platform = particle.platform;
		const fixtures = particle.fixtures;
		if (fixtures.length) {
			for (const fixture of fixtures) {
				const dev = this._ctx.deviceManager.getDevice({ fixture: fixture.name, platform });
				this._ctx.devices.push(dev);
				this._ctx.fixtures.set(dev.id, fixture);
				this._deviceLog(dev).verbose(`Target device: ${dev.displayName}`);
			}
		} else {
			const dev = this._ctx.deviceManager.getDevice({ platform });
			this._ctx.devices.push(dev);
			this._deviceLog(dev).verbose(`Target device: ${dev.displayName}`);
		}
		for (const dev of this._ctx.devices) {
			dev.on('reset', this._onDeviceReset);
		}
	}

	async _shutdownDevices() {
		let recoveryErr = null;
		if (this._ctx.devices) {
			for (const dev of this._ctx.devices) {
				dev.off('reset', this._onDeviceReset);
				if (dev.deviceLogPaused) {
					dev.resumeDeviceLog();
					if (this._ctx.deviceLogDir) {
						await dev.readDeviceLog({ timeout: DEVICE_LOG_READ_TIMEOUT, all: true });
					}
				}
				dev.stopDeviceLog();
				if (this._ctx.deviceLogDir) {
					dev.markDeviceLogFile('suite finished');
					dev.setDeviceLogFile(null);
				}
				try {
					this._deviceLog(dev).verbose('Resetting device');
					await dev.reset();
				} catch (e) {
					this._deviceLog(dev).warn(`Error while resetting device: ${e.message}`);
				}
				await dev.close();
				this._ctx.deviceManager.releaseDevice(dev);
			}
			recoveryErr = this.takeRecoveryResetsError({}, 'after the last test');
			delete this._ctx.devices;
		}
		delete this._ctx.fixtures;
		return recoveryErr;
	}

	_onDeviceReset() {
		const test = this._ctx.runner.currentTest;
		if (test) {
			test.parent.particle.suiteInitialized = false; // TODO: This should be a per-device flag
		}
	}

	_deviceLog(dev) {
		if (this._ctx && this._ctx.fixtures) {
			const f = this._ctx.fixtures.get(dev.id);
			if (f) {
				return new DeviceLog({ name: f.name, log: this._log }); // FIXME
			}
		}
		return this._log;
	}
}

module.exports = {
	PlatformSuite
};
