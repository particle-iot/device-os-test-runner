'use strict';
const { expect, sinon } = require('../test');
const { PlatformSuite } = require('./suite');

describe('PlatformSuite', () => {
	beforeEach(async () => {
	});

	afterEach(async () => {
		// sinon.restore();
	});

	it('provides init()');
	it('provides shutdown()');
	it('provides runTest()');

	describe('USB recovery resets', () => {
		let log;
		let suite;
		let devA;
		let devB;

		function fakeDevice(id) {
			return {
				id,
				resets: 0,
				takeRecoveryResets() {
					const n = this.resets;
					this.resets = 0;
					return n;
				},
				checkPanicAfterTest: sinon.stub().resolves(null)
			};
		}

		function jsTest(parent) {
			return { particle: { devices: [] }, parent };
		}

		beforeEach(() => {
			log = {
				error: sinon.stub(), warn: sinon.stub(), info: sinon.stub(), verbose: sinon.stub(),
				debug: sinon.stub(), silly: sinon.stub()
			};
			suite = new PlatformSuite({ suite: {}, log });
			devA = fakeDevice('a');
			devB = fakeDevice('b');
			suite._ctx = { devices: [devA, devB] };
		});

		it('takeRecoveryResetsError() takes the resets of every device and names them', () => {
			devA.resets = 1;
			devB.resets = 2;
			const err = suite.takeRecoveryResetsError(jsTest({ particle: {} }));
			expect(err.message).to.equal('Device was reset by USB recovery during the test: a, b');
			expect(devA.resets).to.equal(0);
			expect(devB.resets).to.equal(0);
			expect(suite.takeRecoveryResetsError(jsTest({ particle: {} }))).to.be.null;
		});

		it('runTest() discards resets from before the first test', async () => {
			const parent = { particle: {} };
			devA.resets = 1;
			await suite.runTest(jsTest(parent));
			expect(devA.resets).to.equal(0);
		});

		it('runTest() fails a test when the device was reset since the previous test', async () => {
			const parent = { particle: {} };
			await suite.runTest(jsTest(parent));
			devB.resets = 1;
			await expect(suite.runTest(jsTest(parent))).to.be.rejectedWith(
				'Device was reset by USB recovery since the previous test');
			await suite.runTest(jsTest(parent));
		});

		it('runTest() discards resets left by a failed previous test', async () => {
			const parent = { particle: {} };
			const prev = { ...jsTest(parent), state: 'failed' };
			const next = jsTest(parent);
			parent.tests = [prev, next];
			await suite.runTest(prev);
			devA.resets = 1;
			await suite.runTest(next);
			expect(devA.resets).to.equal(0);
			expect(log.warn).to.have.been.calledWithMatch('previous, failed test');
		});

		it('runTest() discards resets before the first test with a warning', async () => {
			devA.resets = 1;
			await suite.runTest(jsTest({ particle: {} }));
			expect(log.warn).to.have.been.calledWithMatch('before the first test');
			expect(log.error).to.not.have.been.called;
		});

		describe('wrapTestFn()', () => {
			function wrapped(fn) {
				const test = { fn, particle: { devices: [] } };
				suite.wrapTestFn(test);
				return test;
			}

			it('keeps a synchronous test synchronous', () => {
				expect(wrapped(() => 1).fn()).to.equal(1);
			});

			it('fails a synchronous test during which a device was reset', () => {
				const test = wrapped(() => {
					devA.resets = 1;
				});
				expect(() => test.fn()).to.throw('Device was reset by USB recovery during the test');
			});

			it('fails an asynchronous test during which a device was reset', async () => {
				const test = wrapped(async () => {
					devB.resets = 1;
					return 1;
				});
				await expect(test.fn()).to.be.rejectedWith('Device was reset by USB recovery during the test');
				expect(devB.resets).to.equal(0);
			});

			it('passes an asynchronous test without resets and keeps the context', async () => {
				const ctx = { name: 'ctx' };
				const test = wrapped(async function() {
					return this.name;
				});
				expect(await test.fn.call(ctx)).to.equal('ctx');
			});

			it('rethrows the error of a failing test and discards resets', async () => {
				const test = wrapped(async () => {
					devA.resets = 1;
					throw new Error('assertion');
				});
				await expect(test.fn()).to.be.rejectedWith('assertion');
				expect(devA.resets).to.equal(0);
			});

			it('checks the running test rather than the one it was created for', async () => {
				const test = wrapped(async () => {
					devA.resets = 1;
				});
				await test.fn.call({ test: { particle: { devices: [] }, timedOut: true } });
				expect(devA.resets).to.equal(1);
			});

			it('leaves resets alone once the test has timed out', async () => {
				const test = wrapped(async () => {
					test.timedOut = true;
					devA.resets = 1;
				});
				await test.fn();
				expect(devA.resets).to.equal(1);
			});

			it('does not wrap tests that take a done callback', () => {
				const fn = (done) => done();
				expect(wrapped(fn).fn).to.equal(fn);
			});
		});

		it('runTest() reports a panic and discards resets of all devices', async () => {
			const parent = { particle: {} };
			await suite.runTest(jsTest(parent));
			devA.checkPanicAfterTest.resolves(new Error('Device panicked during test'));
			devA.resets = 1;
			devB.resets = 1;
			await expect(suite.runTest(jsTest(parent))).to.be.rejectedWith('Device panicked during test');
			expect(devA.resets).to.equal(0);
			expect(devB.resets).to.equal(0);
		});
	});
});
