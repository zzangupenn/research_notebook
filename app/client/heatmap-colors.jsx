import React from 'react';
import { appearanceDefaults, validAppearanceColor, heatmapPresets } from '../appearance.mjs';

const fields = [
  { key: 'activity_color', label: 'Activity heat map', help: 'Saved entries and completed to-dos.' },
  { key: 'todo_color', label: 'To-do deadline heat', help: 'Open to-dos due on each day.' },
];

export function HeatmapColorControls({ appearance, onChange }) {
  const preset = heatmapPresets.find(item => item.activity_color === appearance.activity_color.toLowerCase() && item.todo_color === appearance.todo_color.toLowerCase());
  return <div className="heat-color-settings">
    <div className="heat-color-heading"><div><h3>Heat map accents</h3><p>Separate colors for updates and to-do deadlines.</p></div>
      <label>Color pair<select aria-label="Heat map color pair" value={preset?.id || ''} onChange={event => {
        const selected = heatmapPresets.find(item => item.id === event.target.value);
        if (selected) onChange({ activity_color: selected.activity_color, todo_color: selected.todo_color });
      }}><option value="" disabled>Custom colors</option>{heatmapPresets.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
    </div>
    <div className="heat-color-pickers">{fields.map(({ key, label, help }) => {
      const valid = validAppearanceColor(appearance[key]);
      return <div className="heat-color-picker" key={key}>
        <label htmlFor={'notebook-' + key}>{label}</label><small>{help}</small>
        <div className="color-input-row"><input id={'notebook-' + key} type="color" value={valid ? appearance[key] : appearanceDefaults[key]} onChange={event => onChange({ [key]: event.target.value })}/>
          <input aria-label={label + ' hex'} value={appearance[key]} maxLength={7} pattern="#[0-9a-fA-F]{6}" onChange={event => onChange({ [key]: event.target.value })} spellCheck="false" aria-invalid={!valid}/>
        </div>
        {!valid && <small className="error-text">Enter a six-digit color, such as {appearanceDefaults[key]}.</small>}
      </div>;
    })}</div>
  </div>;
}

export function HeatmapColorPreview() {
  return <section className="heat-color-preview" aria-label="Heat map color preview"><h3>Heat map preview</h3><p>More activity means a stronger fill. To-do deadlines use the band below the date.</p>
    <div className="heat-preview-row"><span>Activity</span><div>{[0, 1, 2, 3, 4].map(level => <span key={level} className={'activity-day level-' + level}>{level === 4 ? '4+' : level}</span>)}</div></div>
    <div className="heat-preview-row"><span>To-dos due</span><div>{[0, 1, 2, 3, 4].map(level => <span key={level} className={`activity-day due-level-${level} ${level ? 'has-due' : ''}`}>{level === 4 ? '4+' : level}<i className="activity-due-band" aria-hidden="true"/></span>)}</div></div>
  </section>;
}
