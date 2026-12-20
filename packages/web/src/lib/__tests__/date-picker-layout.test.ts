import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { datePopoverPlacement } from '../../components/DatePicker.js';

const viewport = (width: number, height = 844) => ({ left: 0, top: 0, width, height });

describe('日期弹层窄屏布局', () => {
  it('keeps a 296px picker inside a 320px viewport when the trigger is on the right', () => {
    const placement = datePopoverPlacement(
      { left: 270, top: 120, right: 302, bottom: 160 },
      { width: 296, height: 360 },
      viewport(320),
    );

    expect(placement.left).toBe(16);
    expect(placement.width).toBe(296);
    expect(placement.left + placement.width).toBe(312);
    expect(placement.flipped).toBe(false);
  });

  it('clamps an oversized panel to the viewport safe area', () => {
    const placement = datePopoverPlacement(
      { left: 20, top: 100, right: 52, bottom: 140 },
      { width: 420, height: 360 },
      viewport(320),
    );

    expect(placement.width).toBe(304);
    expect(placement.left).toBe(8);
    expect(placement.left + placement.width).toBe(312);
  });

  it('opens above the trigger when the keyboard leaves more room above', () => {
    const placement = datePopoverPlacement(
      { left: 240, top: 560, right: 280, bottom: 600 },
      { width: 296, height: 360 },
      viewport(390, 680),
    );

    expect(placement.flipped).toBe(true);
    expect(placement.bottom).toBe(126);
    expect(placement.top).toBeUndefined();
    expect(placement.maxHeight).toBe(546);
  });

  it('keeps the picker below when the lower side has enough room', () => {
    const placement = datePopoverPlacement(
      { left: 30, top: 80, right: 70, bottom: 120 },
      { width: 296, height: 220 },
      viewport(390, 844),
    );

    expect(placement.flipped).toBe(false);
    expect(placement.top).toBe(126);
    expect(placement.bottom).toBeUndefined();
  });

  it('uses fixed positioning and a viewport max width as a CSS regression guard', () => {
    const css = readFileSync(new URL('../../components/calendar.css', import.meta.url), 'utf8');
    expect(css).toContain('.ac-dp-popover {\n  position: fixed;');
    expect(css).toContain('max-width: calc(100vw - 16px);');
  });
});
