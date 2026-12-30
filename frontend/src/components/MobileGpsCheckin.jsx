import React, { useState, useEffect } from 'react';

export default function MobileGpsCheckin({ currentUser }) {
  const [gpsStatus, setGpsStatus] = useState(null);
  const [dailyCheckins, setDailyCheckins] = useState([]);
  const [loading, setLoading] = useState(false);
  const [resultMsg, setResultMsg] = useState(null);

  const loadData = async () => {
    if (!currentUser?.id) return;
    try {
      const [sRes, cRes] = await Promise.all([
        fetch(`/api/attendance/my-gps-status/${currentUser.id}?t=${Date.now()}`),
        fetch(`/api/attendance/my-daily-checkins/${currentUser.id}?t=${Date.now()}`)
      ]);
      if (sRes.ok) setGpsStatus(await sRes.json());
      if (cRes.ok) setDailyCheckins(await cRes.json());
    } catch (err) {
      console.error('Failed to load GPS check-in data:', err);
    }
  };

  useEffect(() => {
    loadData();
  }, [currentUser?.id]);

  const sendCheckin = async (lat, lng, actionType = 'checkin') => {
    try {
      const res = await fetch('/api/attendance/mobile-checkin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rep_id: currentUser?.id,
          latitude: lat,
          longitude: lng,
          action_type: actionType,
          gps_verified: true
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setResultMsg({ ok: true, text: data.message });
        await loadData();
      } else {
        setResultMsg({ ok: false, text: data.error || '❌ أنت خارج نطاق العمل المحدد لك' });
      }
    } catch (err) {
      setResultMsg({ ok: false, text: '❌ تعذر الاتصال بالسيرفر' });
    } finally {
      setLoading(false);
    }
  };

  const handlePunch = (actionType = 'checkin') => {
    if (!currentUser?.id) return;
    setLoading(true);
    setResultMsg(null);

    if (!window.isSecureContext) {
      setLoading(false);
      return setResultMsg({
        ok: false,
        text: '❌ المتصفح يمنع قراءة موقعك الفعلي (GPS) لأن الرابط حالياً HTTP وليس HTTPS. يجب فتح الموقع عبر HTTPS للتحقق من موقعك.'
      });
    }

    if (!navigator.geolocation) {
      setLoading(false);
      return setResultMsg({ ok: false, text: '❌ جهازك أو المتصفح لا يدعم تحديد الموقع (GPS).' });
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        sendCheckin(pos.coords.latitude, pos.coords.longitude, actionType);
      },
      (err) => {
        setLoading(false);
        const msg = err.code === 1
          ? '❌ تم رفض صلاحية الموقع (GPS). يجب السماح للمتصفح بالوصول لموقعك لإثبات الحضور.'
          : err.code === 3
            ? '❌ انتهت مهلة قراءة الـ GPS. تأكد من تشغيل الـ GPS في الهاتف وحاول مرة أخرى.'
            : '❌ تعذر تحديد موقعك الجغرافي الحالي (GPS).';
        setResultMsg({ ok: false, text: msg });
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
    );
  };

  const isCheckoutMode = gpsStatus?.attendance_mode === 'checkin_checkout';

  return (
    <div style={{ padding: '1rem', maxWidth: '720px', margin: '0 auto', direction: 'rtl', color: '#f8fafc' }}>
      <div style={{ background: 'var(--bg-secondary, #1e293b)', padding: '1.5rem', borderRadius: '22px', border: '1px solid var(--border-color, #334155)', marginBottom: '1.25rem', textAlign: 'center' }}>
        <h3 style={{ margin: 0, fontWeight: 900, fontSize: '1.3rem' }}>
          📍 إثبات الحضور بالموقع (GPS)
        </h3>
        <p style={{ margin: '0.4rem 0 1rem 0', fontSize: '0.86rem', color: '#94a3b8' }}>
          اضغط على الزر بالأسفل للتحقق من وجودك داخل النطاق المحدد لك وتسجيل الحضور مباشرة.
        </p>

        {gpsStatus && (
          <div style={{ background: 'rgba(15,23,42,0.6)', border: '1px solid #334155', borderRadius: '14px', padding: '0.8rem 1rem', marginBottom: '1.25rem', fontSize: '0.86rem', color: '#cbd5e1' }}>
            {gpsStatus.allow_multi_location ? (
              <span>🗺️ النطاق المسموح: <strong>مواقع وفروع الشركة المعتمدة</strong></span>
            ) : Array.isArray(gpsStatus.assigned_zones) && gpsStatus.assigned_zones.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '0.45rem', alignItems: 'center' }}>
                <span>🎯 الأماكن المحددة لك:</span>
                {gpsStatus.assigned_zones.map(z => (
                  <span key={z.id} style={{ background: 'rgba(56,189,248,0.14)', border: '1px solid rgba(56,189,248,0.35)', padding: '0.2rem 0.6rem', borderRadius: '8px', color: '#38bdf8', fontWeight: 'bold' }}>
                    📍 {z.name} <span style={{ color: '#4ade80', fontSize: '0.78rem' }}>({z.radius_meters}م)</span>
                  </span>
                ))}
              </div>
            ) : (
              <span>📍 النطاق المسموح: <strong>موقع الشركة المعتمد</strong></span>
            )}
          </div>
        )}

        <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'center', flexWrap: 'wrap' }}>
          <button
            type="button"
            disabled={loading}
            onClick={() => handlePunch('checkin')}
            style={{
              flex: 1,
              minWidth: '220px',
              padding: '1rem 1.5rem',
              borderRadius: '16px',
              border: 'none',
              background: 'linear-gradient(135deg, #10b981, #059669)',
              color: '#fff',
              fontWeight: 900,
              fontSize: '1.08rem',
              cursor: 'pointer',
              boxShadow: '0 6px 20px rgba(16,185,129,0.35)'
            }}
          >
            {loading ? '⏳ جاري التحقق من موقعك...' : '📍 إثبات الحضور'}
          </button>

          {isCheckoutMode && (
            <button
              type="button"
              disabled={loading}
              onClick={() => handlePunch('checkout')}
              style={{
                minWidth: '200px',
                padding: '1rem 1.35rem',
                borderRadius: '16px',
                border: 'none',
                background: 'linear-gradient(135deg, #0ea5e9, #2563eb)',
                color: '#fff',
                fontWeight: 900,
                fontSize: '1.02rem',
                cursor: 'pointer'
              }}
            >
              🚪 إثبات الانصراف
            </button>
          )}
        </div>

        {resultMsg && (
          <div style={{
            marginTop: '1.15rem',
            padding: '0.9rem 1rem',
            borderRadius: '14px',
            fontWeight: 'bold',
            fontSize: '0.92rem',
            background: resultMsg.ok ? 'rgba(16,185,129,0.16)' : 'rgba(239,68,68,0.16)',
            border: `1px solid ${resultMsg.ok ? '#10b981' : '#ef4444'}`,
            color: resultMsg.ok ? '#86efac' : '#fca5a5'
          }}>
            {resultMsg.text}
          </div>
        )}
      </div>

      {/* Today's punches */}
      <div style={{ background: 'var(--bg-primary, #0f172a)', padding: '1.25rem', borderRadius: '20px', border: '1px solid var(--border-color, #334155)' }}>
        <h4 style={{ margin: '0 0 0.85rem 0', color: '#38bdf8' }}>📋 بصمات اليوم ({dailyCheckins.length})</h4>
        {dailyCheckins.length === 0 ? (
          <div style={{ color: '#94a3b8', fontSize: '0.86rem' }}>لم تسجل بصمة اليوم بعد.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            {dailyCheckins.map(c => (
              <div key={c.id} style={{ padding: '0.75rem 1rem', background: '#1e293b', borderRadius: '12px', border: '1px solid #334155', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem', fontSize: '0.84rem' }}>
                <div>
                  <strong style={{ color: '#f8fafc' }}>{c.work_zone_name || c.device_name}</strong>
                  <div style={{ color: '#94a3b8', fontSize: '0.76rem', marginTop: '0.2rem' }}>{c.notes || '—'}</div>
                </div>
                <div style={{ textAlign: 'left' }}>
                  {c.check_in ? (
                    <div style={{ color: '#38bdf8', fontWeight: 'bold' }}>
                      حضور: {new Date(c.check_in).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}
                    </div>
                  ) : (
                    <div style={{ color: '#fbbf24', fontSize: '0.78rem', fontWeight: 'bold' }}>
                      ⚠️ لم يسجل حضور
                    </div>
                  )}
                  {c.check_out && (
                    <div style={{ color: '#4ade80', fontWeight: 'bold' }}>
                      انصراف: {new Date(c.check_out).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
