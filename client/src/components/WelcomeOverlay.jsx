import ParticleCanvas from './ParticleCanvas';
import './WelcomeOverlay.css';

export default function WelcomeOverlay({ name = '', fading = false, onDismiss }) {
  return (
    <div
      className={`welcome-overlay ${fading ? 'is-fading' : ''}`}
      id="welcome-overlay"
      role="status"
      aria-live="polite"
      onClick={onDismiss}
    >
      <div className="welcome-bg-layer" aria-hidden="true">
        <div className="welcome-orb welcome-orb-1" />
        <div className="welcome-orb welcome-orb-2" />
        <ParticleCanvas />
      </div>

      <div className="welcome-content">
        <div className="welcome-logo-mark">Z</div>
        <h1 className="welcome-title text-gradient">Welcome..</h1>
        {name && <p className="welcome-subtitle">{name}</p>}
      </div>
    </div>
  );
}
