import { Icon } from './Icon';
import React, { useState, useEffect } from 'react';
import { useLanguage } from '../locales';
import {
  getStoredCookies,
  setStoredCookies,
  removeStoredCookies,
  hasStoredCookies,
  getStoredCookiesSize,
  getCookieDomainSamples,
  normalizeCookies,
  countValidCookies,
  hasValidCookieLines,
} from '../utils/cookieUtils';

interface CookiesModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCookieStatusChange?: (hasCookies: boolean) => void;
}

export const CookiesModal: React.FC<CookiesModalProps> = ({
  isOpen,
  onClose,
  onCookieStatusChange,
}) => {
  const { t, language } = useLanguage();
  const isDesktopApp = Boolean((window as any).clipdonsDesktop?.isDesktop);
  const [cookieText, setCookieText] = useState<string>('');
  const [isCookieActive, setIsCookieActive] = useState<boolean>(false);
  const [cookieSize, setCookieSize] = useState<number>(0);
  const [cookieCount, setCookieCount] = useState<number>(0);
  const [sampleLines, setSampleLines] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [message, setMessage] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState<boolean>(false);

  const loadStatus = () => {
    const raw = getStoredCookies();
    const active = hasStoredCookies();
    const size = getStoredCookiesSize();
    const count = countValidCookies(raw);
    const samples = getCookieDomainSamples(raw);

    setIsCookieActive(active);
    setCookieSize(size);
    setCookieCount(count);
    setSampleLines(samples);
    setCookieText(raw);

    if (onCookieStatusChange) {
      onCookieStatusChange(active);
    }
  };

  useEffect(() => {
    if (isOpen) {
      loadStatus();
      setMessage(null);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const readFileContent = (file: File) => {
    const reader = new FileReader();
    reader.onload = (event) => {
      const buffer = event.target?.result as ArrayBuffer;
      if (!buffer) return;
      const bytes = new Uint8Array(buffer);
      let encoding = 'utf-8';
      if (bytes.length >= 2) {
        if (bytes[0] === 0xFF && bytes[1] === 0xFE) {
          encoding = 'utf-16le';
        } else if (bytes[0] === 0xFE && bytes[1] === 0xFF) {
          encoding = 'utf-16be';
        } else if (bytes[1] === 0x00) {
          encoding = 'utf-16le';
        }
      }
      try {
        const decoder = new TextDecoder(encoding);
        const content = decoder.decode(bytes).replace(/\ufeff/g, '').replace(/\0/g, '');
        setCookieText(content);

        // Auto-save and activate the cookies immediately upon uploading/dropping file!
        const normalized = normalizeCookies(content);
        if (hasValidCookieLines(normalized)) {
          setStoredCookies(normalized);
          loadStatus();
          const validNum = countValidCookies(normalized);
          setMessage({
            text: t.cookies.fileLoadedAndSaved(file.name, validNum),
            type: 'success'
          });
        } else {
          setMessage({
            text: t.cookies.fileLoadedInfo(file.name, (content.length / 1024).toFixed(1)),
            type: 'info'
          });
        }
      } catch (err: any) {
        setMessage({ text: `Failed to read file: ${err.message}`, type: 'error' });
      }
    };
    reader.readAsArrayBuffer(file);
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) readFileContent(file);
  };

  const handleSave = () => {
    if (!cookieText.trim()) {
      setMessage({ text: t.cookies.emptyError, type: 'error' });
      return;
    }
    setIsLoading(true);
    setMessage(null);

    try {
      const normalized = normalizeCookies(cookieText);
      if (!normalized || !hasValidCookieLines(normalized)) {
        setMessage({ text: t.cookies.emptyError, type: 'error' });
        setIsLoading(false);
        return;
      }

      setStoredCookies(normalized);
      loadStatus();
      setMessage({ text: t.cookies.saveSuccess, type: 'success' });
    } catch (err: any) {
      setMessage({ text: err.message || t.cookies.saveFailed, type: 'error' });
    } finally {
      setIsLoading(false);
    }
  };

  const executeDeleteCookies = () => {
    setIsLoading(true);
    setMessage(null);
    try {
      removeStoredCookies();
      fetch('/api/cookies', { method: 'DELETE' }).catch(() => {});
      loadStatus();
      setMessage({ text: t.cookies.deletedSuccess, type: 'info' });
    } catch (err: any) {
      setMessage({ text: err.message || t.cookies.removeFailed, type: 'error' });
    } finally {
      setIsLoading(false);
      setShowDeleteConfirm(false);
    }
  };

  const openInSystemBrowser = (targetUrl: string) => {
    const desktopApi = (window as any).clipdonsDesktop;
    if (desktopApi?.openExternal) {
      desktopApi.openExternal(targetUrl);
    } else {
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="cookies-modal-card" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="studio-modal-header">
          <div className="studio-header-title">
            <div className="studio-icon-badge"><Icon name="key" /></div>
            <div>
              <div className="studio-title-row">
                <h2>{t.cookies.modalTitle}</h2>
                <span className={`status-pill ${isCookieActive ? 'active' : 'inactive'}`}>
                  {isCookieActive ? t.cookies.statusActive : t.cookies.statusInactive}
                </span>
              </div>
              <p className="studio-header-desc">
                {t.cookies.headerDesc}
              </p>
            </div>
          </div>
          <button className="studio-close-btn" onClick={onClose}>
            ✕
          </button>
        </div>

        {/* Scrollable Content Area */}
        <div className="cookies-modal-scrollable">
          {/* Status banner */}
          <div className="cookies-status-section">
            {isCookieActive ? (
              <div className="cookie-status-box active">
                <span className="status-icon"><Icon name="key" /></span>
                <div className="status-info">
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <strong>{t.cookies.installedTitle}</strong>
                    {cookieCount > 0 && (
                      <span style={{ fontSize: '0.75rem', padding: '0.1rem 0.5rem', borderRadius: '9999px', background: 'rgba(16, 185, 129, 0.2)', color: "#18865b", border: '1px solid rgba(16, 185, 129, 0.3)' }}>
                        {cookieCount} cookies
                      </span>
                    )}
                  </div>
                  <p>
                    {t.cookies.installedDesc(cookieSize)}
                  </p>
                  {sampleLines.length > 0 && (
                    <details className="cookie-preview-details">
                      <summary>{t.cookies.viewDomains(sampleLines.length)}</summary>
                      <div className="cookie-preview-code">
                        {sampleLines.map((line, idx) => (
                          <div key={idx}>{line}</div>
                        ))}
                      </div>
                    </details>
                  )}
                </div>
                <button
                  type="button"
                  className="btn-danger-outline"
                  onClick={() => setShowDeleteConfirm(true)}
                  disabled={isLoading}
                  style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', whiteSpace: 'nowrap' }}
                >
                  {t.cookies.clearCookiesBtn}
                </button>
              </div>
            ) : (
              <div className="cookie-status-box warning">
                <span className="status-icon"><Icon name="warning" /></span>
                <div className="status-info">
                  <strong>{t.cookies.noCookiesTitle}</strong>
                  <p>
                    {t.cookies.noCookiesDesc}
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* Separate Storage Security Notice */}
          <div className="cookies-storage-notice">
            <span className="cookies-notice-icon"><Icon name="key" /></span>
            <span>{t.cookies.clearCookiesNotice}</span>
          </div>

          {message && (
            <div className={`cookie-alert-box alert-${message.type}`}>
              {message.text}
            </div>
          )}

          {/* Desktop Real-Browser Guided Shortcut (Google blocks embedded Electron login) */}
          {isDesktopApp && (
            <div className="desktop-youtube-login-card">
              <div className="desktop-yt-login-header">
                <span className="desktop-yt-badge">
                  {language === 'id' ? '💡 CARA TERCEPAT DI APLIKASI DESKTOP' : '💡 DESKTOP QUICK GUIDE'}
                </span>
                <h3>
                  {language === 'id' ? 'Ambil Cookies via Browser Asli (Sekali Setup)' : 'Export Cookies via Your Regular Browser'}
                </h3>
                <p>
                  {language === 'id'
                    ? 'Google memblokir login di dalam jendela aplikasi desktop ("browser may not be secure"). Buka Chrome/Edge biasa lewat tombol di bawah, export cookies.txt, lalu seret filenya ke kotak bawah.'
                    : 'Google blocks login inside desktop app windows. Use your normal Chrome/Edge browser via the buttons below, export cookies.txt, and drop it below.'}
                </p>
              </div>
              <div className="desktop-yt-shortcut-row">
                <button
                  type="button"
                  className="desktop-yt-shortcut-btn primary"
                  onClick={() => openInSystemBrowser('https://chromewebstore.google.com/search/Get%20cookies.txt%20LOCALLY')}
                >
                  <span>🧩</span>
                  <span>{language === 'id' ? '1. Buka Extension di Chrome' : '1. Open Chrome Extension'}</span>
                </button>
                <button
                  type="button"
                  className="desktop-yt-shortcut-btn"
                  onClick={() => openInSystemBrowser('https://www.youtube.com')}
                >
                  <span>▶️</span>
                  <span>{language === 'id' ? '2. Buka YouTube di Browser' : '2. Open YouTube.com'}</span>
                </button>
              </div>
              <span className="desktop-yt-footnote">
                {language === 'id'
                  ? 'Catatan: Upload File Lokal & Google Drive tidak memerlukan cookies sama sekali. Banyak video YouTube juga tetap bisa dianalisis tanpa cookies.'
                  : 'Note: Local File Upload & Google Drive never require cookies.'}
              </span>
            </div>
          )}

          {/* Input & Upload */}
          <div className="cookies-body-section">
            <div className="cookies-upload-row">
              <label className="cookies-file-label">
                {t.cookies.chooseFile}
                <input
                  type="file"
                  accept=".txt,.json,text/plain,application/json"
                  onChange={handleFileUpload}
                  style={{ display: 'none' }}
                />
              </label>
              <span className="cookies-or-divider">{t.cookies.orPaste}</span>
            </div>

            <textarea
              className="cookies-textarea"
              rows={isDesktopApp ? 6 : 7}
              placeholder={`# Netscape HTTP Cookie File (.txt) or JSON format (.json):\n# http://curl.haxx.se/rfc/cookie_spec.html\n.youtube.com\tTRUE\t/\tTRUE\t1750000000\tSID\t...\n\n# Or paste JSON format from Cookie-Editor / EditThisCookie:\n[{"domain": ".youtube.com", "name": "SID", "value": "..."}]`}
              value={cookieText}
              onChange={(e) => setCookieText(e.target.value)}
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const file = e.dataTransfer.files?.[0];
                if (file) readFileContent(file);
              }}
            />

            {!isDesktopApp && (
              <div className="cookies-guide-card">
                <h4>{t.cookies.guideTitle}</h4>
                <ol>
                  <li>
                    {t.cookies.guideStep1Prefix}
                    <strong>{t.cookies.guideStep1Name}</strong>
                    {t.cookies.guideStep1Suffix}
                  </li>
                  <li>
                    {t.cookies.guideStep2Prefix}
                    <a href="https://www.youtube.com" target="_blank" rel="noopener noreferrer">YouTube.com</a>
                    {t.cookies.guideStep2Suffix}
                  </li>
                  <li>
                    {t.cookies.guideStep3Prefix}
                    <strong>{t.cookies.guideStep3Export}</strong>
                    {t.cookies.guideStep3Suffix}
                  </li>
                </ol>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="studio-modal-footer">
          <button className="studio-btn-cancel" onClick={onClose}>
            {t.cookies.closeBtn}
          </button>
          <button
            className="studio-btn-render glowing-btn"
            onClick={handleSave}
            disabled={isLoading || !cookieText.trim()}
          >
            {isLoading ? t.cookies.savingBtn : t.cookies.saveBtn}
          </button>
        </div>

        {/* Clear Cookies Confirmation Modal */}
        {showDeleteConfirm && (
          <div className="custom-confirm-modal-overlay" style={{ zIndex: 10005 }}>
            <div className="custom-confirm-modal-card">
              <div className="confirm-modal-icon-wrap" style={{ background: "rgba(32, 109, 230, 0.15)", borderColor: "rgba(32, 109, 230, 0.18)", color: "#c53b3b" }}><Icon name="key" /></div>
              <h3 className="confirm-modal-title">{t.cookies.clearCookiesConfirmTitle}</h3>
              <p className="confirm-modal-desc">
                {t.cookies.clearCookiesConfirmDesc}
              </p>
              <div className="confirm-modal-actions">
                <button
                  type="button"
                  className="btn-confirm-cancel"
                  onClick={() => setShowDeleteConfirm(false)}
                  disabled={isLoading}
                >
                  {t.cookies.clearCookiesConfirmKeep}
                </button>
                <button
                  type="button"
                  className="btn-confirm-purge"
                  onClick={executeDeleteCookies}
                  disabled={isLoading}
                >
                  {isLoading ? t.cookies.deletingBtn : t.cookies.clearCookiesConfirmPurge}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
