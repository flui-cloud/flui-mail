import { ChangeDetectionStrategy, Component, ViewEncapsulation, computed, input } from '@angular/core';
import type { DayVolume } from './models';

const W = 700;
const H = 268;
const PAD = { left: 34, right: 8, top: 16, bottom: 30 };
const PLOT_W = W - PAD.left - PAD.right;
const PLOT_H = H - PAD.top - PAD.bottom;

/** A gap wide enough that the two segments never read as a single mark. */
const SEGMENT_GAP = 2;
/** Only a failure large enough to be the story earns a label of its own. */
const CALLOUT_MIN = 100;

interface Bar {
  label: string;
  tick: string | null;
  hitX: number;
  x: number;
  centre: number;
  deliveredY: number;
  deliveredH: number;
  failedY: number;
  failedH: number;
  callout: string | null;
  calloutY: number;
  title: string;
}

@Component({
  selector: 'fm-volume-chart',
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  template: `
    <svg [attr.viewBox]="viewBox" role="img" [attr.aria-label]="summary()">
      <g class="fm-grid">
        @for (line of gridLines(); track line.value) {
          <line [attr.x1]="padLeft" [attr.x2]="innerRight" [attr.y1]="line.y" [attr.y2]="line.y" />
          <text [attr.x]="padLeft - 8" [attr.y]="line.y + 4" text-anchor="end" class="fm-tick">{{ line.value }}</text>
        }
      </g>

      @for (bar of bars(); track bar.label) {
        <g class="fm-bar">
          <rect class="fm-bar__hit" [attr.x]="bar.hitX" [attr.y]="padTop" [attr.width]="band()" [attr.height]="plotH" />
          <rect [attr.x]="bar.x" [attr.width]="barWidth()" [attr.y]="bar.deliveredY" [attr.height]="bar.deliveredH"
                rx="2" fill="var(--fm-series-1)" />
          <rect [attr.x]="bar.x" [attr.width]="barWidth()" [attr.y]="bar.failedY" [attr.height]="bar.failedH"
                rx="2" fill="var(--fm-series-2)" />
          @if (bar.callout) {
            <text [attr.x]="bar.x + barWidth()" [attr.y]="bar.calloutY" text-anchor="end" class="fm-callout">
              {{ bar.callout }}
            </text>
          }
          @if (bar.tick) {
            <text [attr.x]="bar.centre" [attr.y]="height - 9" text-anchor="middle" class="fm-tick">{{ bar.tick }}</text>
          }
          <title>{{ bar.title }}</title>
        </g>
      }
    </svg>
  `,
})
export class VolumeChart {
  readonly days = input.required<readonly DayVolume[]>();
  readonly ticks = input<readonly string[]>([]);

  protected readonly viewBox = `0 0 ${W} ${H}`;
  protected readonly height = H;
  protected readonly padLeft = PAD.left;
  protected readonly padTop = PAD.top;
  protected readonly innerRight = W - PAD.right;
  protected readonly plotH = PLOT_H;

  protected readonly band = computed(() => PLOT_W / Math.max(this.days().length, 1));
  protected readonly barWidth = computed(() => Math.min(26, this.band() * 0.52));

  /** Round the axis up to a clean step so the tallest bar never touches the top. */
  protected readonly max = computed(() => {
    const tallest = Math.max(...this.days().map((d) => d.delivered + d.failed), 1);
    const step = 100;
    return Math.ceil((tallest * 1.08) / step) * step;
  });

  protected readonly gridLines = computed(() => {
    const max = this.max();
    return [0, max / 2, max].map((value) => ({ value, y: this.y(value) }));
  });

  protected readonly summary = computed(() => {
    const days = this.days();
    const failed = days.reduce((sum, d) => sum + d.failed, 0);
    const sent = days.reduce((sum, d) => sum + d.delivered + d.failed, 0);
    return `Daily volume by outcome over ${days.length} days: ${sent.toLocaleString()} sent, ${failed.toLocaleString()} failed.`;
  });

  protected readonly bars = computed<Bar[]>(() => {
    const band = this.band();
    const width = this.barWidth();
    const ticks = new Set(this.ticks());

    return this.days().map((day, i) => {
      const hitX = PAD.left + band * i;
      const centre = hitX + band / 2;
      const deliveredH = (day.delivered / this.max()) * PLOT_H;
      const failedH = (day.failed / this.max()) * PLOT_H;
      const failedTop = this.y(day.delivered + day.failed);

      return {
        label: day.label,
        tick: ticks.has(day.label) ? day.label : null,
        hitX,
        x: centre - width / 2,
        centre,
        deliveredY: this.y(day.delivered),
        deliveredH: Math.max(deliveredH, 1),
        failedY: failedTop,
        failedH: Math.max(failedH - SEGMENT_GAP, 1),
        callout: day.failed >= CALLOUT_MIN ? `${day.failed} failed` : null,
        calloutY: failedTop - 8,
        title: `${day.label} — ${day.delivered.toLocaleString()} delivered, ${day.failed.toLocaleString()} failed`,
      };
    });
  });

  private y(value: number): number {
    return PAD.top + PLOT_H - (value / this.max()) * PLOT_H;
  }
}
