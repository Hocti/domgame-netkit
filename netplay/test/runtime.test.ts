import { describe, expect, it, vi } from 'vitest';
import { composeNetplay } from '../src/index.js';

describe('NetplayRuntime', () => {
	it('routes lifecycle calls without hiding the independent components', () => {
		const host = { snapshot: { term: 0 } };
		const start = { declareReady: vi.fn(), reportProgress: vi.fn(), receive: vi.fn(() => false), dispose: vi.fn() };
		const pulse = { receive: vi.fn(() => true), advanceFrame: vi.fn(), tick: vi.fn(), dispose: vi.fn() };
		const checkpoint = { receive: vi.fn(() => true), advanceFrame: vi.fn() };
		const runtime = composeNetplay({ host, start, pulse, checkpoint } as never);
		runtime.ready();
		runtime.reportLoading(0.5);
		expect(runtime.receiveControl('peer', new Uint8Array())).toBe(true);
		expect(runtime.receiveBulk('peer', new Uint8Array())).toBe(true);
		runtime.tick(42);
		runtime.dispose();
		expect(start.declareReady).toHaveBeenCalledOnce();
		expect(pulse.advanceFrame).toHaveBeenCalledWith(42);
		expect(checkpoint.advanceFrame).toHaveBeenCalledWith(42);
		expect(start.dispose).toHaveBeenCalledOnce();
		expect(pulse.dispose).toHaveBeenCalledOnce();
	});
	
	it('short-circuits pulse decoding when start consumed the packet', () => {
		const start = { receive: vi.fn(() => true) };
		const pulse = { receive: vi.fn(() => true) };
		const runtime = composeNetplay({ start, pulse } as never);
		expect(runtime.receiveControl('peer', new Uint8Array())).toBe(true);
		expect(pulse.receive).not.toHaveBeenCalled();
	});
});
