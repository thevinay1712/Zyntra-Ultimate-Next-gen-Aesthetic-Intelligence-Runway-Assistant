import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { authAPI } from '../lib/api';
import './Navbar.css';

/* SVG Icons */
const IconWardrobe = () => (
  <svg viewBox="0 0 24 24" className="icon icon-sm"><path d="M20.38 3.46L16 2a8 8 0 0 1-8 0L3.62 3.46a2 2 0 0 0-1.34 2.23l.58 3.47a1 1 0 0 0 .99.84H6v10c0 1.1.9 2 2 2h8a2 2 0 0 0 2-2V10h2.15a1 1 0 0 0 .99-.84l.58-3.47a2 2 0 0 0-1.34-2.23z" /></svg>
);
const IconCamera = () => (
  <svg viewBox="0 0 24 24" className="icon icon-sm"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" /><circle cx="12" cy="13" r="4" /></svg>
);
const IconSparkles = () => (
  <svg viewBox="0 0 24 24" className="icon icon-sm"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" /></svg>
);
const IconCpu = () => (
  <svg viewBox="0 0 24 24" className="icon icon-sm"><rect x="4" y="4" width="16" height="16" rx="2" /><rect x="9" y="9" width="6" height="6" /><line x1="9" y1="1" x2="9" y2="4" /><line x1="15" y1="1" x2="15" y2="4" /><line x1="9" y1="20" x2="9" y2="23" /><line x1="15" y1="20" x2="15" y2="23" /><line x1="20" y1="9" x2="23" y2="9" /><line x1="20" y1="14" x2="23" y2="14" /><line x1="1" y1="9" x2="4" y2="9" /><line x1="1" y1="14" x2="4" y2="14" /></svg>
);
const IconLogOut = () => (
  <svg viewBox="0 0 24 24" className="icon icon-sm"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" /></svg>
);
const IconGlassesAR = () => (
  <svg viewBox="0 0 24 24" className="icon icon-sm" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 10h4a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10z" />
    <path d="M16 10h4a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2V10z" />
    <path d="M8 12h8" />
    <path d="M4 10V6" />
    <path d="M20 10V6" />
  </svg>
);
const IconTrash = () => (
  <svg viewBox="0 0 24 24" className="icon icon-sm"><polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /><line x1="10" y1="11" x2="10" y2="17" /><line x1="14" y1="11" x2="14" y2="17" /></svg>
);
const IconAlert = () => (
  <svg viewBox="0 0 24 24" className="icon icon-sm"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" /></svg>
);
const IconX = () => (
  <svg viewBox="0 0 24 24" className="icon icon-sm"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
);

export default function Navbar() {
  const { user, logout, deleteAccount } = useAuth();
  const { success, error: toastError } = useToast();
  const location = useLocation();
  const navigate = useNavigate();

  const [showAccountModal, setShowAccountModal] = useState(false);
  const [confirmStep, setConfirmStep] = useState(false);
  const [confirmInput, setConfirmInput] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [accountSummary, setAccountSummary] = useState(null);
  const [summaryLoading, setSummaryLoading] = useState(false);

  const navItems = [
    { path: '/dashboard', label: 'Wardrobe', Icon: IconWardrobe },
    { path: '/upload', label: 'Upload', Icon: IconCamera },
    { path: '/outfits', label: 'Outfits', Icon: IconSparkles },
    { path: '/recommend', label: 'AI Stylist', Icon: IconCpu },
    { path: '/avatar', label: 'AR Try-On', Icon: IconGlassesAR },
  ];

  const openAccountModal = async () => {
    setShowAccountModal(true);
    setConfirmStep(false);
    setConfirmInput('');
    setDeleteError('');
    setSummaryLoading(true);
    try {
      const { data } = await authAPI.getAccountSummary();
      setAccountSummary(data.summary);
    } catch {
      setAccountSummary({ clothesCount: 0, outfitsCount: 0, tryOnJobsCount: 0 });
    } finally {
      setSummaryLoading(false);
    }
  };

  const closeAccountModal = () => {
    if (deleting) return;
    setShowAccountModal(false);
    setConfirmStep(false);
    setConfirmInput('');
    setDeleteError('');
  };

  useEffect(() => {
    if (!showAccountModal) return;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !deleting) {
        setShowAccountModal(false);
        setConfirmStep(false);
        setConfirmInput('');
        setDeleteError('');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showAccountModal, deleting]);

  const handleDeleteAccount = async (e) => {
    e.preventDefault();
    if (confirmInput.trim() !== 'DELETE') {
      setDeleteError('Please type DELETE in all caps to confirm.');
      return;
    }

    setDeleting(true);
    setDeleteError('');
    try {
      await deleteAccount('DELETE');
      setShowAccountModal(false);
      success('Your account and all uploaded data have been permanently deleted.');
      navigate('/', { replace: true });
    } catch (err) {
      const msg = err.response?.data?.message || 'Failed to delete account. Please try again.';
      setDeleteError(msg);
      toastError(msg);
    } finally {
      setDeleting(false);
    }
  };

  const userInitial = user?.name ? user.name.trim().charAt(0).toUpperCase() : 'Z';

  return (
    <>
      <nav className="navbar" id="main-navbar">
        <div className="navbar-inner container">
          <Link to="/dashboard" className="logo-link">
            <div className="logo-mark" style={{ width: 32, height: 32, fontSize: '1rem' }}>Z</div>
            <span className="logo-text" style={{ fontSize: '1.25rem' }}>Zyntra</span>
          </Link>

          <div className="navbar-links">
            {navItems.map((item) => {
              const isActive = location.pathname === item.path || (item.path === '/avatar' && location.pathname === '/tryon');
              return (
                <Link
                  key={item.path}
                  to={item.path}
                  className={`nav-link ${isActive ? 'active' : ''}`}
                  id={`nav-${item.label.toLowerCase().replace(/[^a-z0-9]/g, '-')}`}
                >
                  <item.Icon />
                  <span className="nav-label">{item.label}</span>
                </Link>
              );
            })}
          </div>

          <div className="navbar-actions">
            {user && (
              <div className="navbar-user">
                <button
                  type="button"
                  className="user-profile-trigger"
                  onClick={openAccountModal}
                  id="btn-user-account"
                  title="Account settings & deletion"
                  aria-haspopup="dialog"
                  aria-expanded={showAccountModal}
                >
                  <span className="user-avatar">{userInitial}</span>
                  <span className="user-greeting">Hi, {user.name}</span>
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={logout}
                  id="btn-logout"
                  title="Log out"
                >
                  <IconLogOut />
                  <span>Logout</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </nav>

      {showAccountModal && user && createPortal(
        <div
          className="account-modal-overlay"
          onClick={closeAccountModal}
          role="dialog"
          aria-modal="true"
          aria-labelledby="account-modal-title"
        >
          <div className="account-modal glass-card" onClick={(e) => e.stopPropagation()}>
            <div className="account-modal-header">
              <div className="account-identity">
                <div className="account-avatar-lg">{userInitial}</div>
                <div>
                  <h3 id="account-modal-title" className="account-user-name">{user.name}</h3>
                  <p className="account-user-email">{user.email}</p>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-icon btn-ghost"
                onClick={closeAccountModal}
                disabled={deleting}
                aria-label="Close account modal"
              >
                <IconX />
              </button>
            </div>

            <div className="account-summary-grid">
              <div className="account-stat-box">
                <span className="account-stat-val">
                  {summaryLoading ? '—' : (accountSummary?.clothesCount ?? 0)}
                </span>
                <span className="account-stat-label">Uploaded Items</span>
              </div>
              <div className="account-stat-box">
                <span className="account-stat-val">
                  {summaryLoading ? '—' : (accountSummary?.outfitsCount ?? 0)}
                </span>
                <span className="account-stat-label">Saved Outfits</span>
              </div>
              <div className="account-stat-box">
                <span className="account-stat-val">
                  {summaryLoading ? '—' : (accountSummary?.tryOnJobsCount ?? 0)}
                </span>
                <span className="account-stat-label">Try-On Renders</span>
              </div>
            </div>

            <div className="account-danger-zone">
              <div className="danger-zone-head">
                <IconAlert />
                <span>Danger Zone — Permanent Account Deletion</span>
              </div>
              <p className="danger-zone-desc">
                Deleting your account permanently removes your profile, all uploaded garments and images, saved outfits, and virtual try-on renders. This action cannot be undone.
              </p>

              {!confirmStep ? (
                <div className="account-modal-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={closeAccountModal}
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    id="btn-init-delete-account"
                    onClick={() => setConfirmStep(true)}
                  >
                    <IconTrash />
                    <span>Delete Account</span>
                  </button>
                </div>
              ) : (
                <form onSubmit={handleDeleteAccount} className="delete-confirm-form">
                  <label htmlFor="delete-confirm-input" className="delete-confirm-label">
                    Type <code>DELETE</code> to confirm permanent erasure:
                  </label>
                  <input
                    id="delete-confirm-input"
                    type="text"
                    className="input delete-confirm-input"
                    value={confirmInput}
                    onChange={(e) => {
                      setConfirmInput(e.target.value);
                      if (deleteError) setDeleteError('');
                    }}
                    placeholder="Type DELETE"
                    autoFocus
                    disabled={deleting}
                    autoComplete="off"
                  />
                  {deleteError && <p className="delete-error-text">{deleteError}</p>}
                  <div className="account-modal-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        setConfirmStep(false);
                        setConfirmInput('');
                        setDeleteError('');
                      }}
                      disabled={deleting}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="btn btn-danger btn-sm"
                      id="btn-confirm-delete-account"
                      disabled={deleting || confirmInput.trim() !== 'DELETE'}
                    >
                      {deleting ? 'Deleting Everything…' : 'Permanently Delete Account'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
