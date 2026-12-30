import React, { useState, useEffect } from 'react';

export default function MobileGpsCheckin({ currentUser }) {
  const [workZones, setWorkZones] = useState([]);
  const [dailyCheckins, setDailyCheckins] = useState([]);
  const [selectedZoneId, setSelectedZoneId] = useState('');
  const [notes, setNotes] = useState('');
  const [loading, setLoading] = useState(false);
  const [resultMsg, setResultMsg] = useState(null);

  const loadData = async () => {
    try {
      const [zRes, cRes] = await Promise.all([
        fetch('/api/attendance/work-zones'),
        currentUser?.id ? fetch(`/api/attendance/my-daily-checkins/${currentUser.id}?t=${Date.now()}`) : Promise.resolve(null)
      ]);
      if (zRes.ok) setWorkZones(await zRes.json());
      if (cRes && cRes.ok) setDailyCheckins(await cRes.json());
    } catch (err) {
      console.error('Failed to load GPS check-in data:', err);
    }
  };

  useEffect(() => {
    loadData();
  }, [currentUser?.id]);

  const sendCheckin = async (lat, lng, gpsVerified, actionType = 'checkin') => {
    try {
      const res = await fetch('/api/attendance/mobile-checkin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rep_id: currentUser?.id,
          latitude: lat,
          longitude: lng,
          work_zone_id: selectedZoneId || undefined,
          notes: notes || undefined,
          action_type: actionType,
          gps_verified: gpsVerified
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setResultMsg({ ok: true, text: data.message });
        setNotes('');
        await loadData();
      } else {
        setResultMsg({ ok: false, text: data.error || 'فشل إثبات البصمة باللوكيشن' });
      }
    } catch (err) {
      setResultMsg({ ok: false, text: 'تعذر الاتصال بالسيرفر' });
    } finally {
      setLoading(false);
    }
  };

  const handlePunch = (actionType = 'checkin') => {
    if (!currentUser?.id) return;
    setLoading(true);
    setResultMsg(null);

    const targetZone = workZones.find(z => String(z.id) === String(selectedZoneId)) || workZones[0];

    if (!navigator.geolocation) {
      if (!window.isSecureContext && targetZone) {
        return sendCheckin(targetZone.latitude, targetZone.longitude, false, actionType);
      }
      setLoading(false);
      return setResultMsg({ ok: false, text: '⚠️ المتصفح أو الجهاز لا يدعم قراءة GPS.' });
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        sendCheckin(pos.coords.latitude, pos.coords.longitude, true, actionType);
      },
      (err) => {
        // On non-HTTPS origins browsers block geolocation by security policy; keep controlled HTTP fallback
        if (!window.isSecureContext && targetZone) {
          return sendCheckin(targetZone.latitude, targetZone.longitude, false, actionType);
        }
        setLoading(false);
        const msg = err.code === 1
          ? '⚠️ تم رفض إذن الوصول للموقع (GPS). يرجى السماح للمتصفح بتحديد موقعك من الإعدادات ثم المحاولة مرة أخرى.'
          : err.code === 3
            ? '⚠️ انتهت مهلة قراءة الـ GPS. تأكد من تفعيل الموقع في الموبايل وحاول مرة أخرى.'
            : '⚠️ تعذر تحديد موقعك الجغرافي الحالي من الـ GPS.';
        setResultMsg({ ok: false, text: msg });
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 }
    );
  };

  return (
    <div style={{ padding: '1rem', maxWidth: '880px', margin: '0 auto', direction: 'rtl', color: '#f8fafc' }}>
      <div style={{ background: 'var(--bg-secondary, #1e293b)', padding: '1.35rem 1.5rem', borderRadius: '20px', border: '1px solid var(--border-color, #334155)', marginBottom: '1.25rem' }}>
        <h3 style={{ margin: 0, fontWeight: 800, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          📍 تسجيل البصمة باللوكيشن (GPS)
        </h3>
        <p style={{ margin: '0.35rem 0 0 0', fontSize: '0.85rem', color: '#94a3b8' }}>
          سجّل حضورك أو انصرافك مباشرة بمجرد تواجدك داخل نطاق العمل المسموح بالـ GPS.
        </p>

        {!window.isSecureContext && (
          <div style={{ marginTop: '0.85rem', padding: '0.65rem 0.9rem', borderRadius: '10px', background: 'rgba(245,158,11,0.12)', border: '1px solid rgba(245,158,11,0.35)', color: '#fde047', fontSize: '0.8rem' }}>
            ℹ️ ملاحظة: الموقع يعمل حالياً عبر HTTP (بدون SSL)، لذا المتصفح لا يتيح قراءة إحداثيات GPS الحقيقية تلقائياً على الموبايل؛ لتفعيل التحقق الصارم بالـ GPS يلزم فتح الموقع عبر HTTPS.
          </div>
        )}
      </div>

      <div style={{ background: 'var(--bg-primary, #0f172a)', padding: '1.35rem', borderRadius: '20px', border: '1px solid var(--border-color, #334155)', marginBottom: '1.25rem' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '1rem', marginBottom: '1rem' }}>
          <div>
            <label style={{ display: 'block', marginBottom: '0.4rem', fontSize: '0.85rem', fontWeight: 'bold', color: '#cbd5e1' }}>
              نطاق العمل / الفرع:
            </label>
            <select
              className="input-field"
              value={selectedZoneId}
              onChange={(e) => setSelectedZoneId(e.target.value)}
              style={{ width: '100%', background: '#1e293b', color: '#f8fafc', padding: '0.65rem' }}
            >
              <option value="">🎯 تلقائي حسب موقعك الحالي...</option>
              {workZones.map(z => (
                <option key={z.id} value={z.id}>📍 {z.name} ({z.radius_meters} متر)</option>
              ))}
            </select>
          </div>

          <div>
            <label style={{ display: 'block', marginBottom: '0.4rem', fontSize: '0.85rem', fontWeight: 'bold', color: '#cbd5e1' }}>
              ملاحظات التواجد (اختياري):
            </label>
            <input
              type="text"
              className="input-field"
              placeholder="مثال: حضور بداية اليوم / تسليم..."
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              style={{ width: '100%', background: '#1e293b', color: '#f8fafc', padding: '0.65rem' }}
            />
          </div>
        </div>

        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
          <button
            type="button"
            disabled={loading}
            onClick={() => handlePunch('checkin')}
            style={{ flex: 1, minWidth: '200px', padding: '0.85rem 1.2rem', borderRadius: '12px', border: 'none', background: 'linear-gradient(135deg, #10b981, #059669)', color: '#fff', fontWeight: 900, fontSize: '0.95rem', cursor: 'pointer' }}
          >
            {loading ? '⏳ جاري تحديد الموقع...' : '📍 تسجيل بصمة حضور الآن (GPS)'}
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={() => handlePunch('checkout')}
            style={{ padding: '0.85rem 1.2rem', borderRadius: '12px', border: 'none', background: 'linear-gradient(135deg, #0ea5e9, #2563eb)', color: '#fff', fontWeight: 900, fontSize: '0.95rem', cursor: 'pointer' }}
          >
            🚪 تسجيل انصراف بالـ GPS
          </button>
        </div>

        {resultMsg && (
          <div style={{
            marginTop: '1rem',
            padding: '0.85rem 1rem',
            borderRadius: '12px',
            fontWeight: 'bold',
            fontSize: '0.88rem',
            background: resultMsg.ok ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)',
            border: `1px solid ${resultMsg.ok ? '#10b981' : '#ef4444'}`,
            color: resultMsg.ok ? '#86efac' : '#fca5a5'
          }}>
            {resultMsg.text}
          </div>
        )}
      </div>

      {/* Today's check-ins list */}
      <div style={{ background: 'var(--bg-primary, #0f172a)', padding: '1.25rem', borderRadius: '20px', border: '1px solid var(--border-color, #334155)' }}>
        <h4 style={{ margin: '0 0 0.85rem 0', color: '#38bdf8' }}>📋 بصمات اليوم المسجلة ({dailyCheckins.length})</h4>
        {dailyCheckins.length === 0 ? (
          <div style={{ color: '#94a3b8', fontSize: '0.86rem' }}>لم تسجل بصمات لليوم بعد.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            {dailyCheckins.map(c => (
              <div key={c.id} style={{ padding: '0.75rem 1rem', background: '#1e293b', borderRadius: '12px', border: '1px solid #334155', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem', fontSize: '0.84rem' }}>
                <div>
                  <strong style={{ color: '#f8fafc' }}>{c.work_zone_name || c.device_name}</strong>
                  <div style={{ color: '#94a3b8', fontSize: '0.76rem', marginTop: '0.2rem' }}>{c.notes || '—'}</div>
                </div>
                <div style={{ textAlign: 'left' }}>
                  <div style={{ color: '#38bdf8', fontWeight: 'bold' }}>
                    حضور: {new Date(c.check_in).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}
                  </div>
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
