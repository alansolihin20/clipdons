import { Icon } from './Icon';
import React, { useState } from 'react';
import { useLanguage } from '../locales';

export interface CookieWarningModalProps {
  isOpen: boolean;
  actionType: 'render' | 'download';
  onClose: () => void;
  onProceedAnyway: () => void;
  onOpenCookiesModal: () => void;
}

export const CookieWarningModal: React.FC<CookieWarningModalProps> = ({
  isOpen,
  actionType,
  onClose,
  onProceedAnyway,
  onOpenCookiesModal,
}) => {
  const { t } = useLanguage();
  const [dontShowAgain, setDontShowAgain] = useState<boolean>(false);

  if (!isOpen) return null;

  const handleProceed = () => {
    if (dontShowAgain) {
      try {
        sessionStorage.setItem('cheatclip_skip_cookie_warning', 'true');
      } catch (e) {
        console.warn('Failed to save cookie warning preference to sessionStorage:', e);
      }
    }
    onProceedAnyway();
  };

  const handleOpenSetup = () => {
    if (dontShowAgain) {
      try {
        sessionStorage.setItem('cheatclip_skip_cookie_warning', 'true');
      } catch (e) {
        console.warn('Failed to save cookie warning preference to sessionStorage:', e);
      }
    }
    onOpenCookiesModal();
  };

  const isRender = actionType === 'render';

  return (
    <div className="custom-confirm-modal-overlay" style={{ zIndex: 10002 }} onClick={onClose}>
      <div
        className="custom-confirm-modal-card cookie-warning-modal-card"
        onClick={(e) => e.stopPropagation()}
        style={{
          maxWidth: '520px',
          padding: '2rem 2.2rem',
          background: "var(--bg-surface-hover)",
          border: '1px solid rgba(245, 158, 11, 0.35)',
          boxShadow: "none",
        }}
      >
        {/* Warning Icon Badge */}
        <div
          style={{
            width: '64px',
            height: '64px',
            borderRadius: '50%',
            background: "var(--bg-surface-hover)",
            border: '1px solid rgba(245, 158, 11, 0.5)',
            boxShadow: "none",
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: '2rem',
            marginBottom: '1.1rem',
          }}
        ><Icon name="key" /></div>

        {/* Modal Title */}
        <h3
          className="confirm-modal-title"
          style={{
            fontSize: '1.25rem',
            fontWeight: 800,
            color: "var(--text-primary)",
            marginBottom: '0.65rem',
            display: 'flex',
            alignItems: 'center',
            gap: '0.45rem',
          }}
        >
          <span style={{ color: "#916100" }}><Icon name="warning" /></span> {t.cookieWarning.modalTitle}
        </h3>

        {/* Description */}
        <p
          className="confirm-modal-desc"
          style={{
            fontSize: '0.86rem',
            color: "var(--text-secondary, var(--text-primary))",
            lineHeight: 1.55,
            marginBottom: '1.25rem',
            textAlign: 'center',
          }}
        >
          {isRender
            ? t.cookieWarning.renderWarningDesc
            : t.cookieWarning.downloadWarningDesc}
        </p>

        {/* Quality Comparison Box */}
        <div
          style={{
            width: '100%',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.65rem',
            marginBottom: '1.35rem',
            padding: '0.9rem 1.1rem',
            borderRadius: '12px',
            background: "var(--bg-inset)",
            border: "1px solid rgba(35, 43, 57, 0.044)",
            textAlign: 'left',
          }}
        >
          {/* Without Cookies */}
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.65rem' }}>
            <span style={{ fontSize: '1rem', flexShrink: 0, marginTop: '2px' }}><Icon name="warning" /></span>
            <div>
              <strong style={{ fontSize: '0.8rem', color: "#c53b3b", display: 'block' }}>
                {t.cookieWarning.withoutCookiesTitle}
              </strong>
              <span style={{ fontSize: '0.74rem', color: "var(--text-primary)" }}>
                {t.cookieWarning.withoutCookiesDesc}
              </span>
            </div>
          </div>

          <div style={{ height: '1px', background: "rgba(35, 43, 57, 0.033)", margin: '0.15rem 0' }} />

          {/* With Cookies */}
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.65rem' }}>
            <span style={{ fontSize: '1rem', flexShrink: 0, marginTop: '2px' }}><Icon name="info" /></span>
            <div>
              <strong style={{ fontSize: '0.8rem', color: "#18865b", display: 'block' }}>
                {t.cookieWarning.withCookiesTitle}
              </strong>
              <span style={{ fontSize: '0.74rem', color: "var(--text-primary)" }}>
                {t.cookieWarning.withCookiesDesc}
              </span>
            </div>
          </div>
        </div>

        {/* Don't show again checkbox */}
        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '0.5rem',
            fontSize: '0.76rem',
            color: "var(--text-secondary, var(--text-primary))",
            cursor: 'pointer',
            marginBottom: '1.4rem',
            userSelect: 'none',
          }}
        >
          <input
            type="checkbox"
            checked={dontShowAgain}
            onChange={(e) => setDontShowAgain(e.target.checked)}
            style={{
              cursor: 'pointer',
              accentColor: '#10b981',
              width: '14px',
              height: '14px',
            }}
          />
          <span>{t.cookieWarning.dontShowAgainSession}</span>
        </label>

        {/* Action Buttons */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '0.65rem',
            width: '100%',
          }}
        >
          {/* Primary Action: Setup Cookies Now */}
          <button
            type="button"
            onClick={handleOpenSetup}
            style={{
              width: '100%',
              padding: '0.8rem 1.2rem',
              borderRadius: '9px',
              border: '1px solid rgba(16, 185, 129, 0.5)',
              background: "var(--bg-surface-hover)",
              color: "var(--text-primary)",
              fontWeight: 700,
              fontSize: '0.88rem',
              cursor: 'pointer',
              boxShadow: "none",
              transition: 'all 0.15s ease',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '0.5rem',
            }}
            onMouseEnter={(e) => {
              (e.currentTarget as HTMLButtonElement).style.filter = 'brightness(1.1)';
              (e.currentTarget as HTMLButtonElement).style.transform = 'translateY(-1px)';
            }}
            onMouseLeave={(e) => {
              (e.currentTarget as HTMLButtonElement).style.filter = 'none';
              (e.currentTarget as HTMLButtonElement).style.transform = 'none';
            }}
          >
            {t.cookieWarning.setupCookiesBtn}
          </button>

          {/* Secondary Action: Proceed Anyway */}
          <div style={{ display: 'flex', gap: '0.6rem', width: '100%' }}>
            <button
              type="button"
              onClick={onClose}
              style={{
                flex: 1,
                padding: '0.65rem 1rem',
                borderRadius: '8px',
                border: "1px solid rgba(35, 43, 57, 0.066)",
                background: "rgba(35, 43, 57, 0.028)",
                color: "var(--text-secondary, var(--text-primary))",
                fontWeight: 600,
                fontSize: '0.82rem',
                cursor: 'pointer',
                transition: 'all 0.15s ease',
              }}
              onMouseEnter={(e) => {
                (e.currentTarget as HTMLButtonElement).style.background = 'rgba(255, 255, 255, 0.1)';
              }}
              onMouseLeave={(e) => {
                (e.currentTarget as HTMLButtonElement).style.background = 'rgba(255, 255, 255, 0.05)';
              }}
            >
              {t.cookieWarning.cancelBtn}
            </button>

            <button
              type="button"
              onClick={handleProceed}
              style={{
                flex: 1.4,
                padding: '0.65rem 1rem',
                borderRadius: '8px',
                border: '1px solid rgba(245, 158, 11, 0.4)',
                background: 'rgba(245, 158, 11, 0.12)',
                color: "#916100",
                fontWeight: 600,
                fontSize: '0.82rem',
                cursor: 'pointer',
                transition: 'all 0.15s ease',
              }}
              onMouseEnter={(e) => {
                (e.currentTarget as HTMLButtonElement).style.background = 'rgba(245, 158, 11, 0.2)';
              }}
              onMouseLeave={(e) => {
                (e.currentTarget as HTMLButtonElement).style.background = 'rgba(245, 158, 11, 0.12)';
              }}
            >
              {t.cookieWarning.proceedAnywayBtn}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
