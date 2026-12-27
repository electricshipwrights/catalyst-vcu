import type { BusName } from '../../shared/bus'
import { INPUT_VIEWS, THEMES, setInputView, setTheme, useInputView, useTheme } from './settings'
import { setSideSoc, stepSideSoc, syncSideSocToBms, useSocAnchor } from './useSide'

function Choice<T extends string>(props: {
  label: string
  values: readonly T[]
  value: T
  onChange: (v: T) => void
}) {
  return (
    <div>
      <div className="settings-label">{props.label}</div>
      <div className="options" style={{ gridTemplateColumns: `repeat(${props.values.length}, 1fr)` }}>
        {props.values.map((v) => (
          <button key={v} className={v === props.value ? 'on' : ''} onClick={() => props.onChange(v)}>
            {v.toUpperCase()}
          </button>
        ))}
      </div>
    </div>
  )
}

function SocControl({ side, label }: { side: BusName; label: string }) {
  const { soc, bmsSoc } = useSocAnchor(side)
  const hasSoc = soc != null
  const hasBms = bmsSoc != null
  return (
    <div className="soc-control">
      <div className="soc-step-row">
        <button className="soc-step" disabled={!hasSoc} onClick={() => stepSideSoc(side, -1)}>
          −
        </button>
        <div className="soc-readout">
          <span className="soc-side">{label}</span>
          <span className={`soc-val ${hasSoc ? '' : 'dim'}`}>{hasSoc ? `${Math.round(soc)}%` : '--'}</span>
        </div>
        <button className="soc-step" disabled={!hasSoc} onClick={() => stepSideSoc(side, 1)}>
          +
        </button>
      </div>
      <div className="soc-actions">
        <button onClick={() => setSideSoc(side, 100)}>100%</button>
        <button disabled={!hasBms} onClick={() => syncSideSocToBms(side)}>
          {hasBms ? `BMS ${Math.round(bmsSoc)}%` : 'BMS'}
        </button>
      </div>
    </div>
  )
}

// Settings view (button C), saved like the bench's toggles
export function SettingsPage() {
  return (
    <div className="page settings">
      <Choice label="THEME" values={THEMES} value={useTheme()} onChange={setTheme} />
      <Choice label="INPUT" values={INPUT_VIEWS} value={useInputView()} onChange={setInputView} />
      <div>
        <div className="settings-label">SOC ANCHOR</div>
        <div className="soc-anchors">
          <SocControl side="port" label="PORT" />
          <SocControl side="stbd" label="STBD" />
        </div>
      </div>
    </div>
  )
}
