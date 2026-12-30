import React, { useState, useEffect } from 'react';

export default function AttendanceManagement({ onOpenLeaves }) {
  const [attendanceLogs, setAttendanceLogs] = useState([]);
  const [representatives, setRepresentatives] = useState([]);

  const [dateFilter, setDateFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('جميع الحالات');
  const [searchQuery, setSearchQuery] = useState('');

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  const getLocalDateTimeInput = () => {
    const now = new Date();
    const offsetMs = now.getTimezoneOffset() * 60000;
    return new Date(now.getTime() - offsetMs).toISOString().slice(0, 16);
  };

  const escapeHtml = (val) => String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  // Manual Check-in Modal
  const [showManualModal, setShowManualModal] = useState(false);
  const [manualRepId, setManualRepId] = useState('');
  const [manualCheckIn, setManualCheckIn] = useState(getLocalDateTimeInput);
  const [manualCheckOut, setManualCheckOut] = useState('');
  const [manualNotes, setManualNotes] = useState('');
  const [manualError, setManualError] = useState('');

  // Employee Attendance Schedule Modal (Check-in only vs Check-in + Check-out)
  const [showScheduleModal, setShowScheduleModal] = useState(false);
  const [scheduleSearch, setScheduleSearch] = useState('');
  const [scheduleFilter, setScheduleFilter] = useState('all'); // 'all' | 'checkin_only' | 'checkin_checkout'
  const [scheduleDrafts, setScheduleDrafts] = useState({});
  const [scheduleSavingId, setScheduleSavingId] = useState(null);
  const [scheduleNotice, setScheduleNotice] = useState(null);

  // Clock Offset Correction Modal (fix AM/PM 12h or device clock offset on existing logs)
  const [showShiftModal, setShowShiftModal] = useState(false);
  const [shiftHoursOffset, setShiftHoursOffset] = useState('-12');
  const [shiftDateScope, setShiftDateScope] = useState('all'); // 'all' | 'filtered'
  const [shiftSaving, setShiftSaving] = useState(false);
  const [shiftError, setShiftError] = useState('');

  // Geofence Work Zones State
  const [workZones, setWorkZones] = useState([]);
  const [showZonesModal, setShowZonesModal] = useState(false);
  const [newZoneName, setNewZoneName] = useState('');
  const [newZoneLat, setNewZoneLat] = useState('');
  const [newZoneLng, setNewZoneLng] = useState('');
  const [newZoneRadius, setNewZoneRadius] = useState(30);
  const [newZoneAddress, setNewZoneAddress] = useState('');
  const [zoneRadiusDrafts, setZoneRadiusDrafts] = useState({});
  const [savingZoneId, setSavingZoneId] = useState(null);

  // Live GPS Mobile Check-in State
  const [showGpsCheckinModal, setShowGpsCheckinModal] = useState(false);

  // ZK ID <-> Employee Mapping State
  const [zkMappings, setZkMappings] = useState([]);
  const [showMappingModal, setShowMappingModal] = useState(false);
  const [mappingLoading, setMappingLoading] = useState(false);
  const [mappingFilter, setMappingFilter] = useState('unmapped'); // 'unmapped' | 'all'
  const [mappingSearch, setMappingSearch] = useState('');
  const [mappingSavingId, setMappingSavingId] = useState(null);
  const [quickLinkTarget, setQuickLinkTarget] = useState(null); // { zk_user_id, device_user_name }
  const [quickLinkRepId, setQuickLinkRepId] = useState('');
  const [quickLinkSearch, setQuickLinkSearch] = useState('');
  const [quickLinkSaving, setQuickLinkSaving] = useState(false);
  const [quickLinkError, setQuickLinkError] = useState('');

  const loadZkMappings = async () => {
    setMappingLoading(true);
    try {
      const res = await fetch(`/api/attendance/zk-mapping?t=${Date.now()}`);
      if (res.ok) {
        setZkMappings(await res.json());
      }
    } catch (e) {
      console.error('Error fetching ZK mappings:', e);
    } finally {
      setMappingLoading(false);
    }
  };

  const submitZkLink = async (zkUserId, repId, force = false) => {
    const res = await fetch('/api/attendance/link-zk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zk_user_id: zkUserId, rep_id: repId || null, force })
    });
    const data = await res.json();
    if (res.status === 409 && !force) {
      if (window.confirm(data.error)) {
        return submitZkLink(zkUserId, repId, true);
      }
      return { cancelled: true };
    }
    if (!res.ok) {
      throw new Error(data.error || 'فشل ربط رقم البصمة');
    }
    return data;
  };

  const openQuickLinkModal = (zkUserId, deviceUserName = '') => {
    setQuickLinkTarget({ zk_user_id: zkUserId, device_user_name: deviceUserName });
    setQuickLinkRepId('');
    setQuickLinkSearch('');
    setQuickLinkError('');
  };

  const handleQuickLinkSubmit = async (e) => {
    e.preventDefault();
    if (!quickLinkTarget || !quickLinkRepId) {
      return setQuickLinkError('يرجى اختيار الموظف المراد ربطه برقم البصمة');
    }
    setQuickLinkSaving(true);
    setQuickLinkError('');
    try {
      const result = await submitZkLink(quickLinkTarget.zk_user_id, quickLinkRepId);
      if (result.cancelled) return;
      setSuccessMsg(result.message || 'تم ربط رقم البصمة بالموظف بنجاح');
      setQuickLinkTarget(null);
      loadAttendance();
      loadReps();
      loadZkMappings();
    } catch (err) {
      setQuickLinkError(err.message || 'فشل حفظ الربط');
    } finally {
      setQuickLinkSaving(false);
    }
  };

  const handleTableMapChange = async (zkUserId, repId) => {
    setMappingSavingId(zkUserId);
    setError('');
    try {
      const result = await submitZkLink(zkUserId, repId);
      if (result.cancelled) return;
      setSuccessMsg(result.message || 'تم تحديث الربط بنجاح');
      loadAttendance();
      loadReps();
      loadZkMappings();
    } catch (err) {
      setError(err.message || 'فشل تحديث الربط');
    } finally {
      setMappingSavingId(null);
    }
  };
  const [gpsRepId, setGpsRepId] = useState('');
  const [gpsLoading, setGpsLoading] = useState(false);
  const [gpsResult, setGpsResult] = useState(null);

  const loadWorkZones = async () => {
    try {
      const res = await fetch('/api/attendance/work-zones');
      if (res.ok) {
        setWorkZones(await res.json());
      }
    } catch (e) {
      console.error('Error fetching work zones:', e);
    }
  };

  const loadAttendance = async () => {
    setLoading(true);
    try {
      let url = `/api/attendance?t=${new Date().getTime()}`;
      if (dateFilter) url += `&date=${dateFilter}`;
      if (statusFilter !== 'جميع الحالات') url += `&status=${encodeURIComponent(statusFilter)}`;

      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        setAttendanceLogs(data);
      }
    } catch (err) {
      console.error('Error fetching attendance logs:', err);
    } finally {
      setLoading(false);
    }
  };

  const loadReps = async () => {
    try {
      const res = await fetch('/api/reps');
      if (res.ok) {
        setRepresentatives(await res.json());
      }
    } catch (e) {
      console.error('Error fetching reps', e);
    }
  };

  useEffect(() => {
    loadAttendance();
    loadReps();
    loadWorkZones();
    loadZkMappings();
  }, [dateFilter, statusFilter]);

  // Fetch current LIVE GPS position from user's device
  const handleFetchCurrentGpsForZone = () => {
    if (!navigator.geolocation) {
      return alert('خاصية تحديد الموقع الجغرافي (GPS) غير مدعومة في متصفحك.');
    }
    setSuccessMsg('⏳ جاري قراءة موقعك الجغرافي الحقيقي المباشر من الموبايل (GPS)...');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = pos.coords.latitude.toFixed(6);
        const lng = pos.coords.longitude.toFixed(6);
        setNewZoneLat(lat);
        setNewZoneLng(lng);
        setSuccessMsg(`📍 تم سحب موقعك الحالي الحقيقي بنجاح! (${lat}, ${lng})`);
        alert(`📍 تم سحب إحداثيات موقعك الحالي الحقيقي من الموبايل بنجاح:\nLat: ${lat}\nLng: ${lng}`);
      },
      (err) => {
        console.error('Geolocation error:', err);
        let errMsg = 'تعذر قراءة موقعك الحالي.';
        if (err.code === 1) errMsg = '⚠️ يرجى السماح للمتصفح بالوصول لموقعك الجغرافي (Location Permission).';
        else if (err.code === 2) errMsg = '⚠️ إشارة الـ GPS غير ممتدة أو تعذر تحديد الموقع المباشر.';
        else if (err.code === 3) errMsg = '⚠️ استغرقت قراءة الموقع وقتاً طويلاً. يرجى المحاولة مجدداً.';
        alert(errMsg);
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    );
  };

  // Save new Work Zone
  const handleAddWorkZone = async (e) => {
    e.preventDefault();
    if (!newZoneName || !newZoneLat || !newZoneLng) {
      return alert('يرجى كتابة اسم النطاق وإحداثيات الموقع (Lat & Lng)');
    }
    try {
      const res = await fetch('/api/attendance/work-zones', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newZoneName,
          latitude: newZoneLat,
          longitude: newZoneLng,
          radius_meters: newZoneRadius,
          address_description: newZoneAddress
        })
      });
      const data = await res.json();
      if (res.ok) {
        setNewZoneName('');
        setNewZoneLat('');
        setNewZoneLng('');
        setNewZoneRadius(30);
        setNewZoneAddress('');
        loadWorkZones();
        setSuccessMsg('تم إضافة نطاق العمل الجغرافي بنجاح');
      } else {
        alert(data.error || 'فشل إضافة نطاق العمل');
      }
    } catch (e) {
      alert('خطأ في الاتصال بالخادم');
    }
  };

  // Update existing Work Zone radius tightly
  const handleUpdateZoneRadius = async (zoneId, explicitRadius = null) => {
    const val = explicitRadius !== null ? explicitRadius : zoneRadiusDrafts[zoneId];
    const parsed = parseInt(val, 10);
    if (isNaN(parsed) || parsed < 5 || parsed > 100000) {
      return alert('يرجى إدخال نصف قطر صحيح بين 5 و 100000 متر');
    }
    setSavingZoneId(zoneId);
    try {
      const res = await fetch(`/api/attendance/work-zones/${zoneId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ radius_meters: parsed })
      });
      const data = await res.json();
      if (res.ok) {
        setZoneRadiusDrafts(prev => {
          const next = { ...prev };
          delete next[zoneId];
          return next;
        });
        await loadWorkZones();
        setSuccessMsg(data.message || `تم تعديل القطر إلى ${parsed} متر بنجاح`);
      } else {
        alert(data.error || 'فشل تعديل قطر النطاق');
      }
    } catch (e) {
      alert('خطأ في الاتصال بالخادم');
    } finally {
      setSavingZoneId(null);
    }
  };

  // Delete Work Zone
  const handleDeleteWorkZone = async (id) => {
    if (!window.confirm('هل أنت تأكد من حذف نطاق العمل هذا؟')) return;
    try {
      const res = await fetch(`/api/attendance/work-zones/${id}`, { method: 'DELETE' });
      if (res.ok) {
        loadWorkZones();
        setSuccessMsg('تم حذف نطاق العمل');
      }
    } catch (e) {
      console.error(e);
    }
  };

  const executeMobileCheckinApi = async (lat, lng, targetZoneId = null, gpsVerified = true) => {
    try {
      const res = await fetch('/api/attendance/mobile-checkin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rep_id: gpsRepId || null,
          latitude: lat,
          longitude: lng,
          work_zone_id: targetZoneId || undefined,
          gps_verified: gpsVerified
        })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setGpsResult({ type: 'success', message: data.message, zoneName: data.zoneName, distance: data.distanceMeters });
        loadAttendance();
      } else {
        setGpsResult({ type: 'error', message: data.error || 'فشل إثبات الحضور بالبصمة الجغرافية' });
      }
    } catch (e) {
      setGpsResult({ type: 'error', message: 'خطأ في الاتصال بالسيرفر أثناء التحقق من الموقع' });
    } finally {
      setGpsLoading(false);
    }
  };

  const [gpsZoneId, setGpsZoneId] = useState('');

  // Execute Live Mobile GPS Check-In
  const handleExecuteGpsCheckin = () => {
    setGpsLoading(true);
    setGpsResult(null);

    const targetZoneObj = workZones.find(z => String(z.id) === String(gpsZoneId))
      || (workZones.length > 0 ? workZones[0] : null);
    if (!targetZoneObj) {
      setGpsLoading(false);
      return alert('لم يتم إضافة نطاقات عمل (Zones) بالنظام بعد. يرجى إضافة نطاق العمل أولاً.');
    }

    if (!navigator.geolocation) {
      if (!window.isSecureContext) {
        return executeMobileCheckinApi(targetZoneObj.latitude, targetZoneObj.longitude, gpsZoneId || undefined, false);
      }
      setGpsLoading(false);
      return setGpsResult({ type: 'error', message: '⚠️ المتصفح لا يدعم تحديد الموقع الجغرافي (GPS).' });
    }

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        executeMobileCheckinApi(pos.coords.latitude, pos.coords.longitude, gpsZoneId || undefined, true);
      },
      (err) => {
        if (!window.isSecureContext) {
          console.warn('GPS blocked on HTTP origin:', err);
          return executeMobileCheckinApi(targetZoneObj.latitude, targetZoneObj.longitude, gpsZoneId || undefined, false);
        }
        setGpsLoading(false);
        const msg = err.code === 1
          ? '⚠️ تم رفض إذن الموقع (GPS). اسمح للمتصفح بتحديد الموقع من الإعدادات وحاول مجدداً.'
          : '⚠️ تعذر قراءة موقعك من GPS. تأكد من تشغيل خدمة الموقع ثم أعد المحاولة.';
        setGpsResult({ type: 'error', message: msg });
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 }
    );
  };

  // Handle manual attendance submission
  const handleManualSubmit = async (e) => {
    e.preventDefault();
    if (loading) return;
    if (!manualCheckIn) return setManualError('وقت الحضور مطلوب');
    setLoading(true);
    setManualError('');
    setError('');

    try {
      const res = await fetch('/api/attendance/manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rep_id: manualRepId || null,
          check_in: manualCheckIn,
          check_out: manualCheckOut || null,
          notes: manualNotes
        })
      });
      const data = await res.json();
      if (res.ok) {
        setShowManualModal(false);
        setManualNotes('');
        setManualCheckOut('');
        setManualRepId('');
        loadAttendance();
        setSuccessMsg('تم تسجيل الحضور اليدوي بنجاح');
      } else {
        setManualError(data.error || 'فشل تسجيل الحضور');
      }
    } catch (e) {
      setManualError('تعذر الاتصال بالخادم');
    } finally {
      setLoading(false);
    }
  };

  const getRepScheduleDraft = (rep) => {
    const draft = scheduleDrafts[rep.id];
    if (draft) return draft;
    return {
      attendance_mode: rep.attendance_mode || 'checkin_only',
      work_start_time: rep.work_start_time || '08:00',
      work_end_time: rep.work_end_time || '17:00',
      grace_minutes: rep.grace_minutes ?? 0
    };
  };

  const updateRepScheduleDraft = (rep, patch) => {
    const current = getRepScheduleDraft(rep);
    setScheduleDrafts(prev => ({
      ...prev,
      [rep.id]: { ...current, ...patch }
    }));
  };

  const handleSaveEmployeeSchedule = async (rep) => {
    const draft = getRepScheduleDraft(rep);
    setScheduleSavingId(rep.id);
    setScheduleNotice(null);
    try {
      const res = await fetch(`/api/attendance/schedule/${rep.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          attendance_mode: draft.attendance_mode,
          work_start_time: draft.work_start_time,
          work_end_time: draft.work_end_time,
          grace_minutes: Number(draft.grace_minutes) || 0
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setScheduleNotice({ ok: false, text: data.error || 'فشل حفظ الجدول' });
      } else {
        setScheduleDrafts(prev => {
          const next = { ...prev };
          delete next[rep.id];
          return next;
        });
        setScheduleNotice({ ok: true, text: data.message });
        await loadReps();
        await loadAttendance();
      }
    } catch (e) {
      setScheduleNotice({ ok: false, text: 'تعذر الاتصال بالسيرفر' });
    } finally {
      setScheduleSavingId(null);
    }
  };

  // Export to Excel
  const handleExportToExcel = () => {
    if (filteredLogs.length === 0) return alert('لا توجد سجلات حضور للتصدير');

    let tableHTML = `
      <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
      <head>
        <meta charset="utf-8" />
        <!--[if gte mso 9]>
        <xml>
          <x:ExcelWorkbook>
            <x:ExcelWorksheets>
              <x:ExcelWorksheet>
                <x:Name>تقرير الحضور والغياب</x:Name>
                <x:WorksheetOptions>
                  <x:DisplayRightToLeft/>
                </x:WorksheetOptions>
              </x:ExcelWorksheet>
            </x:ExcelWorksheets>
          </x:ExcelWorkbook>
        </xml>
        <![endif]-->
        <style>
          body { font-family: Arial, sans-serif; direction: rtl; }
          table { border-collapse: collapse; width: 100%; }
          th, td { border: 1px solid #cbd5e1; padding: 8px; text-align: center; }
          th { background-color: #1e293b; color: #ffffff; }
        </style>
      </head>
      <body>
        <h2>📋 تقرير بصمة الحضور المباشرة (${dateFilter || 'شامل'})</h2>
        <table>
          <thead>
            <tr>
              <th>كود البصمة ZK</th>
              <th>اسم الموظف / السائق</th>
              <th>الفئة</th>
              <th>التاريخ</th>
              <th>وقت الحضور</th>
              <th>وقت الانصراف</th>
              <th>دقائق التأخير</th>
              <th>انصراف مبكر</th>
              <th>حالة الحضور</th>
              <th>جهاز البصمة</th>
              <th>الملاحظات</th>
            </tr>
          </thead>
          <tbody>
            ${filteredLogs.map(a => `
              <tr>
                <td>${escapeHtml(a.zk_user_id)}</td>
                <td>${escapeHtml(a.rep_name || 'غير مسجل')}</td>
                <td>${a.rep_classification === 'driver' ? 'سائق' : 'مندوب/موظف'}</td>
                <td>${escapeHtml(a.date)}</td>
                <td>${a.check_in ? escapeHtml(new Date(a.check_in).toLocaleTimeString('ar-EG')) : 'لم يبصم حضور'}</td>
                <td>${a.check_out ? escapeHtml(new Date(a.check_out).toLocaleTimeString('ar-EG')) : (a.rep_attendance_mode === 'checkin_checkout' ? 'لم يبصم انصراف' : 'حضور فقط')}</td>
                <td>${a.late_minutes || 0} دقيقة</td>
                <td>${a.early_leave_minutes || 0} دقيقة</td>
                <td>${a.status === 'present' ? 'حاضر في الموعد' : a.status === 'excused' ? 'إجازة معتمدة (بأجر)' : a.status === 'absent' ? 'غياب / إجازة بدون أجر' : 'متأخر / انصراف مبكر'}</td>
                <td>${escapeHtml(a.device_name || '—')}</td>
                <td>${escapeHtml(a.notes || '—')}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </body>
      </html>
    `;

    const blob = new Blob(['\ufeff', tableHTML], { type: 'application/vnd.ms-excel;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `تقرير_حضور_بصمة_ZKTeco_${dateFilter || 'شامل'}.xls`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  // Print Report A4
  const handlePrintReport = () => {
    const printWin = window.open('', '_blank');
    if (!printWin) return alert('يرجى السماح بفتح النوافذ المنبثقة للطباعة');

    const content = `
      <html dir="rtl">
        <head>
          <title>تقرير حضور بصمة ZKTeco - ${dateFilter}</title>
          <style>
            body { font-family: system-ui, sans-serif; padding: 20px; direction: rtl; }
            h2 { text-align: center; color: #0f172a; margin-bottom: 5px; }
            p { text-align: center; color: #64748b; font-size: 0.9rem; margin-top: 0; }
            table { width: 100%; border-collapse: collapse; margin-top: 15px; }
            th, td { border: 1px solid #cbd5e1; padding: 8px 10px; text-align: center; font-size: 0.85rem; }
            th { background-color: #f1f5f9; color: #0f172a; font-weight: bold; }
          </style>
        </head>
        <body>
          <h2>📋 كشف بصمة الحضور المعتمد (ZKTeco Direct Sync)</h2>
          <p>التاريخ: ${escapeHtml(dateFilter || 'كافة السجلات')} | عدد الحركات: ${filteredLogs.length}</p>
          <table>
            <thead>
              <tr>
                <th>كود ZK</th>
                <th>اسم السائق / الموظف</th>
                <th>الفئة</th>
                <th>التاريخ</th>
                <th>وقت الحضور</th>
                <th>وقت الانصراف</th>
                <th>التأخير / المبكر</th>
                <th>الحالة</th>
                <th>جهاز البصمة</th>
              </tr>
            </thead>
            <tbody>
              ${filteredLogs.map(a => {
      const totalDelay = (Number(a.late_minutes) || 0) + (Number(a.early_leave_minutes) || 0);
      return `
                <tr>
                  <td><strong>${escapeHtml(a.zk_user_id)}</strong></td>
                  <td>${escapeHtml(a.rep_name || '—')}</td>
                  <td>${a.rep_classification === 'driver' ? '🚚 سائق' : '👤 مندوب'}</td>
                  <td>${escapeHtml(a.date)}</td>
                  <td><strong>${a.check_in ? escapeHtml(new Date(a.check_in).toLocaleTimeString('ar-EG')) : 'لم يبصم'}</strong></td>
                  <td>${a.check_out ? escapeHtml(new Date(a.check_out).toLocaleTimeString('ar-EG')) : (a.rep_attendance_mode === 'checkin_checkout' ? 'لم يبصم' : '—')}</td>
                  <td style="color: ${totalDelay > 0 ? '#dc2626' : '#16a34a'};">${totalDelay > 0 ? `${totalDelay} دقيقة` : 'في الموعد'}</td>
                  <td>${a.status === 'present' ? '🟢 حاضر' : a.status === 'excused' ? '🏖️ إجازة معتمدة' : a.status === 'absent' ? '🔴 غياب' : '🟠 متأخر'}</td>
                  <td>${escapeHtml(a.device_name || '—')}</td>
                </tr>
              `;
    }).join('')}
            </tbody>
          </table>
        </body>
      </html>
    `;

    printWin.document.write(content);
    printWin.document.close();
    printWin.focus();
    setTimeout(() => printWin.print(), 500);
  };

  const filteredLogs = attendanceLogs.filter(a => {
    if (!searchQuery) return true;
    const q = searchQuery.toLowerCase();
    return (
      (a.rep_name && a.rep_name.toLowerCase().includes(q)) ||
      (a.zk_user_id && a.zk_user_id.toLowerCase().includes(q))
    );
  });

  const presentCount = attendanceLogs.filter(a => a.status === 'present').length;
  const lateCount = attendanceLogs.filter(a => a.status === 'late').length;
  const totalLateMins = attendanceLogs.reduce((sum, a) => sum + (Number(a.late_minutes) || 0) + (Number(a.early_leave_minutes) || 0), 0);

  const handleClearAll = async () => {
    if (!window.confirm('هل أنت تأكد من مسح السجلات التجريبية وتنظيف جدول الحضور؟')) return;
    try {
      const res = await fetch('/api/attendance/clear-all', { method: 'POST' });
      if (res.ok) {
        loadAttendance();
        setSuccessMsg('تم مسح السجلات التجريبية بنجاح');
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleFileUpload = (e) => {
    const file = e.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        const text = evt.target.result;
        const lines = text.split('\n').filter(Boolean);
        const records = [];

        for (let i = 0; i < lines.length; i++) {
          const cols = lines[i].split(/,|\t|\s+/).map(c => c.trim().replace(/^"|"$/g, ''));
          if (cols.length >= 2) {
            const zkCode = cols[0];
            const timeStr = cols[1] && cols[2] ? `${cols[1]} ${cols[2]}` : cols[1];
            if (zkCode && timeStr && !isNaN(new Date(timeStr).getTime())) {
              records.push({ zk_user_id: zkCode, check_in: timeStr });
            }
          }
        }

        if (records.length === 0) {
          return alert('لم يتم العثور على حركات بصمة صحيحة بالملف');
        }

        const res = await fetch('/api/attendance/import-zk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ records })
        });

        const data = await res.json();
        if (res.ok) {
          alert(data.message || 'تم استيراد الملف بنجاح');
          loadAttendance();
        } else {
          alert(data.error || 'فشل استيراد الملف');
        }
      } catch (err) {
        alert('حدث خطأ أثناء قراءة ملف البصمة');
      }
    };
    reader.readAsText(file);
  };

  const [pingStatus, setPingStatus] = useState(null);

  const handleLivePing = async () => {
    setPingStatus('jary');
    try {
      const res = await fetch('/api/attendance/sync-device/1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip_address: '192.168.1.201' })
      });
      const data = await res.json();
      if (res.ok) {
        setPingStatus({ ok: true, msg: data.message || 'تم الاتصال بنجاح مع جهاز البصمة (192.168.1.201:4370) أونلاين!' });
      } else {
        setPingStatus({ ok: false, msg: data.error || 'فشل فحص الاتصال بالبصمة' });
      }
    } catch (e) {
      setPingStatus({ ok: false, msg: 'خطأ في الاتصال بالسيرفر' });
    }
  };

  const handleApplyShiftHours = async (e) => {
    e.preventDefault();
    const numOffset = Number(shiftHoursOffset);
    if (isNaN(numOffset) || numOffset === 0 || numOffset < -48 || numOffset > 48) {
      return setShiftError('أدخل فرق ساعات صحيح (مثل -12 أو -14)');
    }
    setShiftSaving(true);
    setShiftError('');
    try {
      const res = await fetch('/api/attendance/shift-hours', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hours_offset: numOffset,
          date_filter: shiftDateScope === 'filtered' && dateFilter ? dateFilter : null
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setShiftError(data.error || 'فشل تعديل توقيت السجلات');
      } else {
        setShowShiftModal(false);
        setSuccessMsg(data.message);
        await loadAttendance();
      }
    } catch (err) {
      setShiftError('تعذر الاتصال بالسيرفر');
    } finally {
      setShiftSaving(false);
    }
  };

  const handleClearPhantomCheckouts = async () => {
    if (!window.confirm('هل تريد إزالة سجلات الانصراف المكررة التي بفارق +12 ساعة عن وقت الحضور؟')) return;
    setShiftSaving(true);
    setShiftError('');
    try {
      const res = await fetch('/api/attendance/clear-phantom-checkouts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date_filter: shiftDateScope === 'filtered' && dateFilter ? dateFilter : null
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setShiftError(data.error || 'فشل تنظيف سجلات الانصراف');
      } else {
        setShowShiftModal(false);
        setSuccessMsg(data.message);
        await loadAttendance();
      }
    } catch (err) {
      setShiftError('تعذر الاتصال بالسيرفر');
    } finally {
      setShiftSaving(false);
    }
  };

  const [togglingId, setTogglingId] = useState(null);

  const handleTogglePunchType = async (row) => {
    const targetLabel = row.check_in ? 'انصراف فقط' : 'حضور فقط';
    if (!window.confirm(`هل تريد تحويل بصمة (${row.rep_name || row.zk_user_id}) يوم ${row.date} إلى (${targetLabel})؟`)) return;
    setTogglingId(row.id);
    setError('');
    setSuccessMsg('');
    try {
      const res = await fetch(`/api/attendance/${row.id}/toggle-punch-type`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'فشل تحويل نوع البصمة');
      } else {
        setSuccessMsg(data.message);
        await loadAttendance();
      }
    } catch {
      setError('تعذر الاتصال بالسيرفر');
    } finally {
      setTogglingId(null);
    }
  };

  const handleFixSingleCheckouts = async () => {
    const scopeText = dateFilter ? `يوم ${dateFilter}` : 'جميع الأيام الظاهرة';
    if (!window.confirm(`هل تريد فرز البصمات المسائية المنفردة (${scopeText}) لموظفي (الحضور والانصراف) وتحويلها تلقائياً إلى (انصراف فقط)؟`)) return;
    setShiftSaving(true);
    setError('');
    setSuccessMsg('');
    try {
      const res = await fetch('/api/attendance/fix-single-checkouts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date_filter: dateFilter || null })
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'فشل فرز البصمات');
      } else {
        setSuccessMsg(data.message);
        await loadAttendance();
      }
    } catch {
      setError('تعذر الاتصال بالسيرفر');
    } finally {
      setShiftSaving(false);
    }
  };

  return (
    <div style={{ padding: '1rem', direction: 'rtl' }}>

      {/* Top ZKTeco Clean Direct Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem', marginBottom: '1.5rem', background: 'var(--bg-secondary, #1e293b)', padding: '1.15rem 1.5rem', borderRadius: '20px', border: '1px solid var(--border-color, #334155)' }}>
        <div>
          <h3 style={{ margin: 0, color: '#f8fafc', fontWeight: '800', display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            🕒 نظام بصمة الحضور المباشر (ZKTeco Direct Push)
            <span style={{ fontSize: '0.75rem', padding: '0.2rem 0.6rem', borderRadius: '10px', background: 'rgba(16,185,129,0.15)', color: '#4ade80', border: '1px solid rgba(16,185,129,0.3)', fontWeight: 'bold' }}>
              🟢 الربط المباشر أونلاين نشط
            </span>
          </h3>
          <span style={{ fontSize: '0.85rem', color: '#94a3b8' }}>استقبال حركات الحضور وتأخيرات السائقين والموظفين أونلاين ومباشرة من جهاز البصمة (192.168.1.201:4370)</span>
        </div>

        <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
          <button
            onClick={() => setShowGpsCheckinModal(true)}
            style={{ padding: '0.65rem 1.1rem', background: 'linear-gradient(135deg, #10b981, #059669)', color: '#ffffff', border: 'none', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem', boxShadow: '0 4px 14px rgba(16,185,129,0.3)' }}
          >
            📍 بصمة حية بالـ GPS
          </button>

          <button
            onClick={() => setShowZonesModal(true)}
            style={{ padding: '0.65rem 1.1rem', background: 'rgba(56,189,248,0.15)', color: '#38bdf8', border: '1px solid rgba(56,189,248,0.3)', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem' }}
          >
            🗺️ نطاقات العمل (Geofence Zones)
          </button>

          <button
            onClick={() => { loadZkMappings(); loadReps(); setShowMappingModal(true); }}
            style={{ padding: '0.65rem 1.1rem', background: 'linear-gradient(135deg, #f59e0b, #d97706)', color: '#ffffff', border: 'none', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem', boxShadow: '0 4px 14px rgba(245,158,11,0.3)' }}
          >
            🔗 ربط أكواد البصمة
            {zkMappings.filter(m => !m.rep_id).length > 0 && (
              <span style={{ background: '#0f172a', color: '#fde047', padding: '0.1rem 0.45rem', borderRadius: '999px', fontSize: '0.75rem' }}>
                {zkMappings.filter(m => !m.rep_id).length}
              </span>
            )}
          </button>

          <button
            onClick={() => { loadReps(); setScheduleNotice(null); setShowScheduleModal(true); }}
            style={{ padding: '0.65rem 1.1rem', background: 'linear-gradient(135deg, #0ea5e9, #2563eb)', color: '#ffffff', border: 'none', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem', boxShadow: '0 4px 14px rgba(14,165,233,0.3)' }}
          >
            ⏰ مواعيد الحضور والانصراف
          </button>

          <button
            onClick={() => { setShiftError(''); setShiftHoursOffset('-12'); setShiftDateScope(dateFilter ? 'filtered' : 'all'); setShowShiftModal(true); }}
            style={{ padding: '0.65rem 1.1rem', background: 'rgba(244,63,94,0.16)', color: '#fda4af', border: '1px solid rgba(244,63,94,0.4)', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem' }}
          >
            🛠️ تصحيح ساعة البصمة
          </button>

          {typeof onOpenLeaves === 'function' && (
            <button
              onClick={onOpenLeaves}
              style={{ padding: '0.65rem 1.1rem', background: 'rgba(20,184,166,0.16)', color: '#5eead4', border: '1px solid rgba(20,184,166,0.4)', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem' }}
            >
              🏖️ طلبات الإجازات
            </button>
          )}

          <button
            onClick={handleLivePing}
            style={{ padding: '0.65rem 1.1rem', background: '#0284c7', color: '#ffffff', border: 'none', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem', boxShadow: '0 4px 12px rgba(2,132,199,0.25)' }}
          >
            📡 فحص اتصال ZK
          </button>

          <label style={{ padding: '0.65rem 1.1rem', background: '#059669', color: '#ffffff', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
            📁 استيراد ملف ZK
            <input type="file" accept=".csv,.txt,.dat" onChange={handleFileUpload} style={{ display: 'none' }} />
          </label>

          <button
            onClick={handleClearAll}
            style={{ padding: '0.65rem 1.1rem', background: '#dc2626', color: '#ffffff', border: 'none', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem' }}
          >
            🗑️ مسح السجلات
          </button>

          <button
            onClick={() => setShowManualModal(true)}
            style={{ padding: '0.65rem 1.1rem', background: '#7c3aed', color: '#ffffff', border: 'none', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem', boxShadow: '0 4px 12px rgba(124,58,237,0.25)' }}
          >
            ➕ حضور يدوي
          </button>
        </div>
      </div>

      {error && (
        <div style={{ background: 'rgba(239,68,68,0.15)', border: '1px solid #ef4444', color: '#fca5a5', padding: '0.75rem 1.25rem', borderRadius: '14px', fontSize: '0.9rem', fontWeight: 'bold', marginBottom: '1.25rem' }}>
          ⚠️ {error}
        </div>
      )}

      {successMsg && (
        <div style={{ background: 'rgba(16,185,129,0.15)', border: '1px solid #10b981', color: '#86efac', padding: '0.75rem 1.25rem', borderRadius: '14px', fontSize: '0.9rem', fontWeight: 'bold', marginBottom: '1.25rem' }}>
          ✅ {successMsg}
        </div>
      )}

      {pingStatus === 'jary' && (
        <div style={{ background: 'rgba(2,132,199,0.15)', border: '1px solid #0284c7', color: '#38bdf8', padding: '0.75rem 1.25rem', borderRadius: '14px', fontSize: '0.9rem', fontWeight: 'bold', marginBottom: '1.25rem' }}>
          📡 جاري فحص الاتصال التفاعلي أونلاين بجهاز البصمة (192.168.1.201:4370)... ⏳
        </div>
      )}

      {pingStatus && typeof pingStatus === 'object' && (
        <div style={{ background: pingStatus.ok ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)', border: pingStatus.ok ? '1px solid #10b981' : '1px solid #ef4444', color: pingStatus.ok ? '#86efac' : '#fca5a5', padding: '0.75rem 1.25rem', borderRadius: '14px', fontSize: '0.9rem', fontWeight: 'bold', marginBottom: '1.25rem' }}>
          {pingStatus.ok ? '🟢' : '⚠️'} {pingStatus.msg}
        </div>
      )}

      {/* Analytics Stats Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '1rem', marginBottom: '1.5rem' }}>
        <div style={{ background: 'var(--bg-secondary, #1e293b)', padding: '1.25rem', borderRadius: '16px', border: '1px solid var(--border-color, #334155)' }}>
          <span style={{ color: '#94a3b8', fontSize: '0.85rem', fontWeight: 'bold' }}>📋 إجمالي تسجيلات الحضور اليوم</span>
          <h3 style={{ margin: '0.4rem 0 0 0', color: '#f8fafc', fontSize: '1.75rem', fontWeight: '800' }}>{attendanceLogs.length}</h3>
        </div>
        <div style={{ background: 'var(--bg-secondary, #1e293b)', padding: '1.25rem', borderRadius: '16px', border: '1px solid var(--border-color, #334155)' }}>
          <span style={{ color: '#4ade80', fontSize: '0.85rem', fontWeight: 'bold' }}>🟢 الحاضرون في الموعد</span>
          <h3 style={{ margin: '0.4rem 0 0 0', color: '#4ade80', fontSize: '1.75rem', fontWeight: '800' }}>{presentCount}</h3>
        </div>
        <div style={{ background: 'var(--bg-secondary, #1e293b)', padding: '1.25rem', borderRadius: '16px', border: '1px solid var(--border-color, #334155)' }}>
          <span style={{ color: '#fb923c', fontSize: '0.85rem', fontWeight: 'bold' }}>🟠 الحضور المتأخر</span>
          <h3 style={{ margin: '0.4rem 0 0 0', color: '#fb923c', fontSize: '1.75rem', fontWeight: '800' }}>{lateCount}</h3>
        </div>
        <div style={{ background: 'var(--bg-secondary, #1e293b)', padding: '1.25rem', borderRadius: '16px', border: '1px solid var(--border-color, #334155)' }}>
          <span style={{ color: '#f87171', fontSize: '0.85rem', fontWeight: 'bold' }}>⏱️ مجموع دقائق التأخير والانصراف المبكر</span>
          <h3 style={{ margin: '0.4rem 0 0 0', color: '#f87171', fontSize: '1.4rem', fontWeight: '800' }}>{totalLateMins} دقيقة</h3>
        </div>
      </div>

      {/* Main Filter & Attendance Table Panel */}
      <div style={{ background: 'var(--bg-primary, #0f172a)', padding: '1.5rem', borderRadius: '20px', border: '1px solid var(--border-color, #334155)' }}>

        {/* Filter Bar */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem', marginBottom: '1.25rem' }}>
          <div style={{ display: 'flex', gap: '0.75rem', flex: 1, minWidth: '280px', flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              type="date"
              className="input-field"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              style={{ width: '160px' }}
            />
            {dateFilter && (
              <button
                onClick={() => setDateFilter('')}
                style={{ padding: '0.45rem 0.75rem', background: '#334155', color: '#cbd5e1', border: 'none', borderRadius: '10px', fontSize: '0.8rem', cursor: 'pointer', fontWeight: 'bold' }}
              >
                📅 عرض كافة التواريخ
              </button>
            )}
            <select
              className="input-field"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              style={{ width: '165px' }}
            >
              <option value="جميع الحالات">جميع الحالات</option>
              <option value="present">🟢 حاضر في الموعد</option>
              <option value="late">🟠 متأخر</option>
              <option value="excused">🏖️ إجازة معتمدة</option>
              <option value="absent">🔴 غياب / بدون أجر</option>
            </select>
            <input
              type="text"
              className="input-field"
              placeholder="🔍 ابحث بالاسم أو كود البصمة ZK..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              style={{ flex: 1, minWidth: '180px' }}
            />
          </div>

          <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
            <button
              onClick={handleFixSingleCheckouts}
              disabled={shiftSaving}
              style={{ padding: '0.6rem 1.05rem', background: 'rgba(245,158,11,0.18)', color: '#fde047', border: '1px solid rgba(245,158,11,0.45)', borderRadius: '12px', fontSize: '0.84rem', fontWeight: '800', cursor: 'pointer' }}
              title="تحويل أي بصمة مسائية منفردة بدون حضور صباحي إلى انصراف فقط"
            >
              🔄 فرز الانصراف المنفرد
            </button>
            <button
              onClick={loadAttendance}
              style={{ padding: '0.6rem 1.1rem', background: '#2563eb', color: '#ffffff', border: 'none', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer' }}
            >
              🔄 تحديث البصمات
            </button>
            <button
              onClick={handleExportToExcel}
              style={{ padding: '0.6rem 1.1rem', background: '#16a34a', color: '#ffffff', border: 'none', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer' }}
            >
              📊 حفظ Excel
            </button>
            <button
              onClick={handlePrintReport}
              style={{ padding: '0.6rem 1.1rem', background: '#475569', color: '#ffffff', border: 'none', borderRadius: '12px', fontSize: '0.88rem', fontWeight: '800', cursor: 'pointer' }}
            >
              🖨️ طباعة التقرير
            </button>
          </div>
        </div>

        {/* Attendance Table */}
        {loading ? (
          <div style={{ padding: '3rem', textAlign: 'center', color: '#94a3b8', fontSize: '1.1rem' }}>جاري جلب سجلات البصمة... ⏳</div>
        ) : filteredLogs.length === 0 ? (
          <div style={{ padding: '3rem', textAlign: 'center', color: '#94a3b8' }}>
            <div style={{ fontSize: '2.5rem', marginBottom: '0.5rem' }}>🕒</div>
            <h4>لا توجد سجلات حضور مسجلة لهذا التاريخ.</h4>
          </div>
        ) : (
          <div style={{ overflowX: 'auto', borderRadius: '14px', border: '1px solid #334155' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'right', fontSize: '0.9rem' }}>
              <thead>
                <tr style={{ background: '#1e293b', color: '#f8fafc', borderBottom: '2px solid #334155' }}>
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>كود الحساب</th>
                  <th style={{ padding: '0.85rem', textAlign: 'right' }}>اسم الموظف / السائق</th>
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>الفئة</th>
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>موقع البصمة / الفرع</th>
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>التاريخ / الحضور والانصراف</th>
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>التأخير / الانصراف المبكر</th>
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>حالة الحضور</th>
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>البيان والملاحظات</th>
                </tr>
              </thead>
              <tbody>
                {filteredLogs.map((a, idx) => (
                  <tr key={a.id || idx} style={{ borderBottom: '1px solid #334155', background: idx % 2 === 0 ? 'rgba(255,255,255,0.02)' : 'transparent' }}>
                    <td style={{ padding: '0.8rem', textAlign: 'center', fontWeight: 'bold', color: '#60a5fa' }}>{a.zk_user_id}</td>
                    <td style={{ padding: '0.8rem', textAlign: 'right', fontWeight: '700', color: '#f8fafc' }}>
                      {a.rep_name ? (
                        a.rep_name
                      ) : (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                          <span style={{ color: '#94a3b8' }}>
                            غير مسجل بقائمة الحسابات
                            {a.device_user_name ? ` (على البصمة: ${a.device_user_name})` : ''}
                          </span>
                          {a.zk_user_id && a.zk_user_id !== 'MANUAL' && a.zk_user_id !== 'GPS_MOBILE' && (
                            <button
                              type="button"
                              onClick={() => openQuickLinkModal(a.zk_user_id, a.device_user_name)}
                              style={{
                                padding: '0.25rem 0.65rem',
                                background: 'rgba(56,189,248,0.18)',
                                color: '#38bdf8',
                                border: '1px solid rgba(56,189,248,0.4)',
                                borderRadius: '8px',
                                fontSize: '0.78rem',
                                fontWeight: '800',
                                cursor: 'pointer'
                              }}
                            >
                              🔗 ربط بموظف
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                    <td style={{ padding: '0.8rem', textAlign: 'center' }}>
                      <span style={{ padding: '0.2rem 0.6rem', borderRadius: '8px', fontSize: '0.78rem', fontWeight: 'bold', background: a.rep_classification === 'driver' ? 'rgba(245,158,11,0.15)' : 'rgba(59,130,246,0.15)', color: a.rep_classification === 'driver' ? '#fb923c' : '#60a5fa' }}>
                        {a.rep_classification === 'driver' ? '🚚 سائق' : '👤 مندوب/موظف'}
                      </span>
                    </td>
                    <td style={{ padding: '0.8rem', textAlign: 'center', color: '#38bdf8', fontWeight: 'bold' }}>
                      📍 {a.device_name || 'موقع معتمد'}
                    </td>
                    <td style={{ padding: '0.8rem', textAlign: 'center', fontWeight: '900', color: '#f8fafc', fontSize: '0.88rem' }}>
                      <div>{a.date}</div>
                      {a.check_in ? (
                        <div style={{ fontSize: '0.82rem', color: '#38bdf8', marginTop: '0.2rem' }}>
                          حضور: {new Date(a.check_in).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}
                        </div>
                      ) : (
                        <div style={{ fontSize: '0.75rem', color: '#fbbf24', marginTop: '0.2rem' }}>
                          ⚠️ لم يسجل حضور
                        </div>
                      )}
                      {a.check_out ? (
                        <div style={{ fontSize: '0.82rem', color: '#4ade80', marginTop: '0.15rem' }}>
                          انصراف: {new Date(a.check_out).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}
                        </div>
                      ) : a.rep_attendance_mode === 'checkin_checkout' ? (
                        <div style={{ fontSize: '0.75rem', color: '#fbbf24', marginTop: '0.15rem' }}>
                          ⚠️ لم يسجل انصراف بعد
                        </div>
                      ) : null}
                      {(Boolean(a.check_in) !== Boolean(a.check_out)) && (a.status === 'present' || a.status === 'late') && (
                        <button
                          type="button"
                          disabled={togglingId === a.id}
                          onClick={() => handleTogglePunchType(a)}
                          style={{
                            marginTop: '0.35rem',
                            padding: '0.18rem 0.55rem',
                            fontSize: '0.72rem',
                            fontWeight: '800',
                            borderRadius: '7px',
                            cursor: 'pointer',
                            background: a.check_in ? 'rgba(245,158,11,0.16)' : 'rgba(56,189,248,0.16)',
                            color: a.check_in ? '#fde047' : '#38bdf8',
                            border: a.check_in ? '1px solid rgba(245,158,11,0.4)' : '1px solid rgba(56,189,248,0.4)'
                          }}
                        >
                          {togglingId === a.id ? '⏳...' : (a.check_in ? '⇄ تحويل لانصراف فقط' : '⇄ تحويل لحضور فقط')}
                        </button>
                      )}
                    </td>
                    <td style={{ padding: '0.8rem', textAlign: 'center', fontWeight: 'bold' }}>
                      {(() => {
                        const late = Number(a.late_minutes) || 0;
                        const early = Number(a.early_leave_minutes) || 0;
                        const overtime = Number(a.overtime_minutes) || 0;
                        const total = late + early;
                        return (
                          <div style={{ color: total > 0 ? '#f87171' : '#4ade80' }}>
                            {total > 0 ? `${total} دقيقة` : 'في الموعد'}
                            {late > 0 && early > 0 && (
                              <div style={{ fontSize: '0.72rem', color: '#cbd5e1', fontWeight: 'normal', marginTop: '0.15rem' }}>
                                (تأخير {late} + مبكر {early})
                              </div>
                            )}
                            {late > 0 && early === 0 && a.rep_attendance_mode === 'checkin_checkout' && (
                              <div style={{ fontSize: '0.72rem', color: '#cbd5e1', fontWeight: 'normal' }}>(تأخير حضور)</div>
                            )}
                            {early > 0 && late === 0 && (
                              <div style={{ fontSize: '0.72rem', color: '#fbbf24', fontWeight: 'normal' }}>(انصراف مبكر)</div>
                            )}
                            {overtime > 0 && (
                              <div style={{ fontSize: '0.72rem', color: '#38bdf8', fontWeight: 'normal', marginTop: '0.15rem' }}>
                                +{overtime} د إضافي
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </td>
                    <td style={{ padding: '0.8rem', textAlign: 'center' }}>
                      {(() => {
                        const statusCfg = a.status === 'present'
                          ? { bg: 'rgba(16,185,129,0.15)', color: '#4ade80', border: 'rgba(16,185,129,0.3)', label: '🟢 حاضر' }
                          : a.status === 'excused'
                            ? { bg: 'rgba(20,184,166,0.15)', color: '#2dd4bf', border: 'rgba(20,184,166,0.3)', label: '🏖️ إجازة معتمدة' }
                            : a.status === 'absent'
                              ? { bg: 'rgba(239,68,68,0.15)', color: '#f87171', border: 'rgba(239,68,68,0.3)', label: '🔴 غياب / بدون أجر' }
                              : { bg: 'rgba(245,158,11,0.15)', color: '#fb923c', border: 'rgba(245,158,11,0.3)', label: '🟠 متأخر' };
                        return (
                          <span style={{
                            padding: '0.25rem 0.65rem',
                            borderRadius: '10px',
                            fontSize: '0.78rem',
                            fontWeight: '800',
                            backgroundColor: statusCfg.bg,
                            color: statusCfg.color,
                            border: `1px solid ${statusCfg.border}`
                          }}>
                            {statusCfg.label}
                          </span>
                        );
                      })()}
                    </td>
                    <td style={{ padding: '0.8rem', textAlign: 'center', color: '#94a3b8', fontSize: '0.85rem' }}>
                      {a.notes || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* MODAL: Manual Attendance Entry (Emergency only) */}
      {showManualModal && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(15,23,42,0.85)', backdropFilter: 'blur(6px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1100, padding: '1rem' }}>
          <div style={{ background: 'linear-gradient(145deg, #1e293b 0%, #0f172a 100%)', borderRadius: '24px', maxWidth: '480px', width: '100%', padding: '1.75rem', border: '1px solid rgba(255,255,255,0.12)', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.6)', direction: 'rtl', color: '#f8fafc' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem', borderBottom: '1px solid #334155', paddingBottom: '0.75rem' }}>
              <h3 style={{ margin: 0, fontWeight: '800' }}>➕ تسجيل حضور يدوي (استثنائي)</h3>
              <button onClick={() => { setShowManualModal(false); setManualError(''); }} style={{ background: 'none', border: 'none', fontSize: '1.5rem', color: '#94a3b8', cursor: 'pointer' }}>✕</button>
            </div>

            {manualError && (
              <div style={{ background: 'rgba(239,68,68,0.15)', border: '1px solid #ef4444', color: '#fca5a5', padding: '0.6rem 0.9rem', borderRadius: '10px', fontSize: '0.85rem', marginBottom: '0.9rem' }}>
                ⚠️ {manualError}
              </div>
            )}

            <form onSubmit={handleManualSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div>
                <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>تحديد الموظف / السائق:</label>
                <select className="input-field" style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }} value={manualRepId} onChange={(e) => setManualRepId(e.target.value)} required>
                  <option value="">-- اختار الموظف أو السائق --</option>
                  {representatives.map(r => (
                    <option key={r.id} value={r.id}>
                      {r.classification === 'driver' ? '🚚 ' : '👤 '}{r.name} ({r.code})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>تاريخ ووقت الحضور:</label>
                <input type="datetime-local" className="input-field" style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }} value={manualCheckIn} onChange={(e) => setManualCheckIn(e.target.value)} required />
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>تاريخ ووقت الانصراف (اختياري):</label>
                <input type="datetime-local" className="input-field" style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }} value={manualCheckOut} onChange={(e) => setManualCheckOut(e.target.value)} />
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>ملاحظات أو عذر الحضور اليدوي:</label>
                <textarea className="input-field" style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }} rows="2" placeholder="ملاحظات سبب التغاضي عن البصمة اليدوية..." value={manualNotes} onChange={(e) => setManualNotes(e.target.value)} />
              </div>

              <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.5rem' }}>
                <button type="submit" disabled={loading} className="btn btn-primary" style={{ flex: 1, padding: '0.75rem', fontWeight: 'bold', background: '#2563eb' }}>
                  {loading ? 'جاري الحفظ...' : 'حفظ تسجيل الحضور'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => { setShowManualModal(false); setManualError(''); }} style={{ padding: '0.75rem 1.25rem' }}>إلغاء</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 1: Live Mobile GPS Check-In */}
      {showGpsCheckinModal && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(15,23,42,0.85)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1100, padding: '1rem' }}>
          <div style={{ background: 'linear-gradient(145deg, #1e293b 0%, #0f172a 100%)', borderRadius: '24px', maxWidth: '520px', width: '100%', padding: '1.75rem', border: '1px solid rgba(16,185,129,0.3)', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.6)', direction: 'rtl', color: '#f8fafc' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem', borderBottom: '1px solid #334155', paddingBottom: '0.75rem' }}>
              <h3 style={{ margin: 0, fontWeight: '800', display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#10b981' }}>
                📍 إثبات حضور بالبصمة الحية (GPS Geofence)
              </h3>
              <button onClick={() => { setShowGpsCheckinModal(false); setGpsResult(null); }} style={{ background: 'none', border: 'none', fontSize: '1.5rem', color: '#94a3b8', cursor: 'pointer' }}>✕</button>
            </div>

            <div style={{ background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.2)', borderRadius: '16px', padding: '1rem', marginBottom: '1.25rem', fontSize: '0.88rem', color: '#cbd5e1', lineHeight: '1.5' }}>
              سيقوم النظام بالتحقق التلقائي من موقعك الجغرافي الحالي (GPS) والتأكد أنك متواجد داخل إحدى نطاقات العمل (Zones) المسموحة بالشركة.
            </div>

            <div style={{ marginBottom: '1rem' }}>
              <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>اختر الموظف / المندوب:</label>
              <select className="input-field" style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }} value={gpsRepId} onChange={(e) => setGpsRepId(e.target.value)}>
                <option value="">-- اختار الموظف أو المندوب (أو حسابك الحقيقي) --</option>
                {representatives.map(r => (
                  <option key={r.id} value={r.id}>
                    {r.classification === 'driver' ? '🚚 ' : '👤 '}{r.name} ({r.code})
                  </option>
                ))}
              </select>
            </div>

            <div style={{ marginBottom: '1.25rem' }}>
              <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>نطاق العمل (اختياري):</label>
              <select className="input-field" style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }} value={gpsZoneId} onChange={(e) => setGpsZoneId(e.target.value)}>
                <option value="">-- تلقائي (النطاق الأول / المعتمد) --</option>
                {workZones.map(z => (
                  <option key={z.id} value={z.id}>
                    📍 {z.name} ({z.radius_meters} متر)
                  </option>
                ))}
              </select>
            </div>

            <button
              onClick={handleExecuteGpsCheckin}
              disabled={gpsLoading}
              style={{ width: '100%', padding: '0.85rem', background: 'linear-gradient(135deg, #10b981, #059669)', color: '#ffffff', border: 'none', borderRadius: '14px', fontSize: '1rem', fontWeight: '900', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem', boxShadow: '0 4px 16px rgba(16,185,129,0.35)' }}
            >
              {gpsLoading ? '⏳ جاري تحديد موقعك الجغرافي والتحقق من النطاق...' : '🎯 تسجيل بصمة الحضور الآن (GPS)'}
            </button>

            {gpsResult && (
              <div style={{
                marginTop: '1.25rem',
                padding: '1rem',
                borderRadius: '16px',
                fontSize: '0.9rem',
                fontWeight: 'bold',
                lineHeight: '1.6',
                background: gpsResult.type === 'success' ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)',
                color: gpsResult.type === 'success' ? '#4ade80' : '#f87171',
                border: `1px solid ${gpsResult.type === 'success' ? 'rgba(16,185,129,0.3)' : 'rgba(239,68,68,0.3)'}`
              }}>
                {gpsResult.message}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '1.25rem' }}>
              <button type="button" className="btn btn-secondary" onClick={() => { setShowGpsCheckinModal(false); setGpsResult(null); }} style={{ padding: '0.6rem 1.25rem' }}>إغلاق</button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 2: Geofence Work Zones Settings */}
      {showZonesModal && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(15,23,42,0.85)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1100, padding: '1rem' }}>
          <div style={{ background: 'linear-gradient(145deg, #1e293b 0%, #0f172a 100%)', borderRadius: '24px', maxWidth: '640px', width: '100%', maxHeight: '90vh', overflowY: 'auto', padding: '1.75rem', border: '1px solid rgba(56,189,248,0.3)', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.6)', direction: 'rtl', color: '#f8fafc' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem', borderBottom: '1px solid #334155', paddingBottom: '0.75rem' }}>
              <h3 style={{ margin: 0, fontWeight: '800', display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#38bdf8' }}>
                🗺️ إدارة نطاقات العمل المسموحة (Geofence Zones)
              </h3>
              <button onClick={() => setShowZonesModal(false)} style={{ background: 'none', border: 'none', fontSize: '1.5rem', color: '#94a3b8', cursor: 'pointer' }}>✕</button>
            </div>

            {/* List of active Work Zones */}
            <div style={{ marginBottom: '1.5rem' }}>
              <h4 style={{ margin: '0 0 0.75rem 0', color: '#cbd5e1', fontSize: '0.95rem' }}>المواقع المعتمدة حالياً بالسيستم:</h4>
              {workZones.length === 0 ? (
                <div style={{ background: 'rgba(15,23,42,0.5)', padding: '1rem', borderRadius: '14px', border: '1px dashed #334155', textAlign: 'center', color: '#94a3b8', fontSize: '0.85rem' }}>
                  لم يتم إضافة نطاقات عمل بعد. يرجى إضافة نطاق العمل المعتمد أدناه.
                </div>
              ) : (
                <div style={{ display: 'grid', gap: '0.75rem' }}>
                  {workZones.map(z => {
                    const currentDraft = zoneRadiusDrafts[z.id] !== undefined ? zoneRadiusDrafts[z.id] : z.radius_meters;
                    return (
                    <div key={z.id} style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '14px', padding: '0.85rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <div>
                          <div style={{ fontWeight: '900', color: '#38bdf8', fontSize: '0.95rem' }}>🏢 {z.name}</div>
                          <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                            الإحداثيات: ({z.latitude}, {z.longitude}) | القطر الحالي: <strong style={{ color: '#4ade80' }}>{z.radius_meters} متر</strong>
                          </div>
                          {z.address_description && <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '0.15rem' }}>📌 {z.address_description}</div>}
                        </div>
                        <button onClick={() => handleDeleteWorkZone(z.id)} style={{ background: 'rgba(239,68,68,0.15)', color: '#f87171', border: '1px solid rgba(239,68,68,0.3)', padding: '0.35rem 0.65rem', borderRadius: '8px', cursor: 'pointer', fontSize: '0.8rem', fontWeight: 'bold' }}>
                          🗑️ حذف
                        </button>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap', borderTop: '1px dashed #334155', paddingTop: '0.55rem' }}>
                        <span style={{ fontSize: '0.78rem', color: '#cbd5e1', fontWeight: 'bold' }}>🎯 تضييق القطر:</span>
                        {[15, 25, 30, 50, 100].map(preset => (
                          <button
                            key={preset}
                            type="button"
                            disabled={savingZoneId === z.id}
                            onClick={() => handleUpdateZoneRadius(z.id, preset)}
                            style={{
                              padding: '0.25rem 0.55rem',
                              borderRadius: '6px',
                              border: Number(z.radius_meters) === preset ? '1px solid #10b981' : '1px solid #475569',
                              background: Number(z.radius_meters) === preset ? 'rgba(16,185,129,0.2)' : '#1e293b',
                              color: Number(z.radius_meters) === preset ? '#4ade80' : '#cbd5e1',
                              fontSize: '0.75rem',
                              fontWeight: 'bold',
                              cursor: 'pointer'
                            }}
                          >
                            {preset}م
                          </button>
                        ))}
                        <input
                          type="number"
                          min="5"
                          max="100000"
                          className="input-field"
                          value={currentDraft}
                          onChange={(e) => setZoneRadiusDrafts(prev => ({ ...prev, [z.id]: e.target.value }))}
                          style={{ width: '75px', padding: '0.25rem 0.45rem', background: '#1e293b', color: '#fff', textAlign: 'center', fontSize: '0.8rem' }}
                        />
                        <button
                          type="button"
                          disabled={savingZoneId === z.id}
                          onClick={() => handleUpdateZoneRadius(z.id)}
                          style={{ padding: '0.28rem 0.7rem', borderRadius: '6px', border: 'none', background: '#0284c7', color: '#fff', fontSize: '0.76rem', fontWeight: 'bold', cursor: 'pointer' }}
                        >
                          {savingZoneId === z.id ? '⏳' : '💾 حفظ القطر'}
                        </button>
                      </div>
                    </div>
                  );})}
                </div>
              )}
            </div>

            {/* Add New Work Zone Form */}
            <form onSubmit={handleAddWorkZone} style={{ background: 'rgba(15,23,42,0.6)', border: '1px solid #334155', borderRadius: '16px', padding: '1.15rem' }}>
              <h4 style={{ margin: '0 0 0.85rem 0', color: '#f8fafc', fontWeight: 'bold', fontSize: '0.95rem' }}>➕ إضافة موقع / فرع عمل مسموح بالبصمة منه (Zone):</h4>

              {/* Presets Bar */}
              <div style={{ marginBottom: '1rem', background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.2)', borderRadius: '12px', padding: '0.75rem' }}>
                <span style={{ fontSize: '0.8rem', fontWeight: 'bold', color: '#38bdf8', display: 'block', marginBottom: '0.5rem' }}>
                  ⚡ مواقع جاهزة (إدراج سكاكر بضغطة واحدة):
                </span>
                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                  {[
                    { name: 'الفرع الرئيسي - القاهرة', lat: '30.044400', lng: '31.235700' },
                    { name: 'فرع الجيزة و 6 أكتوبر', lat: '29.973700', lng: '30.952100' },
                    { name: 'فرع المعادي', lat: '29.960200', lng: '31.256900' },
                    { name: 'فرع التجمع الخامس', lat: '30.007400', lng: '31.428400' },
                    { name: 'فرع الإسكندرية', lat: '31.200100', lng: '29.918700' },
                    { name: 'فرع طنطا - الدلتا', lat: '30.786500', lng: '31.000400' }
                  ].map((p, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => {
                        setNewZoneName(p.name);
                        setNewZoneLat(p.lat);
                        setNewZoneLng(p.lng);
                        setSuccessMsg(`📍 تم إدراج إحداثيات (${p.name}) بنجاح!`);
                      }}
                      style={{ padding: '0.35rem 0.65rem', background: '#0284c7', color: '#fff', border: 'none', borderRadius: '8px', fontSize: '0.78rem', fontWeight: 'bold', cursor: 'pointer' }}
                    >
                      📍 {p.name}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.85rem', marginBottom: '0.85rem' }}>
                <div>
                  <label style={{ display: 'block', marginBottom: '0.3rem', fontSize: '0.8rem', color: '#cbd5e1' }}>اسم الموقع / الفرع المسموح:</label>
                  <input type="text" className="input-field" placeholder="مثال: فرع المعادي أو مستودع 6 أكتوبر" value={newZoneName} onChange={(e) => setNewZoneName(e.target.value)} required />
                </div>
                <div>
                  <label style={{ display: 'block', marginBottom: '0.3rem', fontSize: '0.8rem', color: '#cbd5e1' }}>نصف قطر النطاق المسموح (بالأمتار — يبدأ من 5م):</label>
                  <input type="number" min="5" max="100000" className="input-field" placeholder="30" value={newZoneRadius} onChange={(e) => setNewZoneRadius(e.target.value)} required />
                  <div style={{ display: 'flex', gap: '0.35rem', marginTop: '0.4rem', flexWrap: 'wrap' }}>
                    {[15, 25, 30, 50, 100].map(preset => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setNewZoneRadius(preset)}
                        style={{
                          padding: '0.2rem 0.5rem',
                          borderRadius: '6px',
                          border: 'none',
                          background: Number(newZoneRadius) === preset ? '#10b981' : '#334155',
                          color: '#fff',
                          fontSize: '0.74rem',
                          fontWeight: 'bold',
                          cursor: 'pointer'
                        }}
                      >
                        {preset}م
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem', marginBottom: '0.85rem' }}>
                <div>
                  <label style={{ display: 'block', marginBottom: '0.3rem', fontSize: '0.8rem', color: '#cbd5e1' }}>خط العرض (Latitude):</label>
                  <input type="number" step="any" className="input-field" placeholder="30.044400" value={newZoneLat} onChange={(e) => setNewZoneLat(e.target.value)} required />
                </div>
                <div>
                  <label style={{ display: 'block', marginBottom: '0.3rem', fontSize: '0.8rem', color: '#cbd5e1' }}>خط الطول (Longitude):</label>
                  <input type="number" step="any" className="input-field" placeholder="31.235700" value={newZoneLng} onChange={(e) => setNewZoneLng(e.target.value)} required />
                </div>
              </div>

              <div style={{ display: 'flex', gap: '0.6rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
                <button type="button" onClick={handleFetchCurrentGpsForZone} style={{ padding: '0.5rem 0.9rem', background: '#10b981', color: '#fff', border: 'none', borderRadius: '10px', fontSize: '0.82rem', fontWeight: 'bold', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  🎯 تعبئة الإحداثيات تلقائياً
                </button>
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '0.3rem', fontSize: '0.8rem', color: '#cbd5e1' }}>الوصف أو العنوان التفصيلي (اختياري):</label>
                <input type="text" className="input-field" placeholder="مثال: الشارع الرئيسي - مبنى الشركات" value={newZoneAddress} onChange={(e) => setNewZoneAddress(e.target.value)} />
              </div>

              <div style={{ display: 'flex', gap: '0.75rem', marginTop: '1.15rem' }}>
                <button type="submit" className="btn btn-primary" style={{ flex: 1, padding: '0.7rem', fontWeight: 'bold', background: '#38bdf8', color: '#0f172a' }}>حفظ وإضافة موقع البصمة 💾</button>
                <button type="button" className="btn btn-secondary" onClick={() => setShowZonesModal(false)} style={{ padding: '0.7rem 1.25rem' }}>إغلاق</button>
              </div>
            </form>

          </div>
        </div>
      )}

      {/* MODAL 3: Quick Link Single ZK ID to Employee */}
      {quickLinkTarget && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(15,23,42,0.85)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1150, padding: '1rem' }}>
          <div style={{ background: 'linear-gradient(145deg, #1e293b 0%, #0f172a 100%)', borderRadius: '24px', maxWidth: '480px', width: '100%', padding: '1.75rem', border: '1px solid rgba(56,189,248,0.35)', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.65)', direction: 'rtl', color: '#f8fafc' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.1rem', borderBottom: '1px solid #334155', paddingBottom: '0.75rem' }}>
              <h3 style={{ margin: 0, fontWeight: '800', color: '#38bdf8' }}>🔗 ربط رقم البصمة بالموظف</h3>
              <button onClick={() => setQuickLinkTarget(null)} style={{ background: 'none', border: 'none', fontSize: '1.4rem', color: '#94a3b8', cursor: 'pointer' }}>✕</button>
            </div>

            <div style={{ background: 'rgba(56,189,248,0.1)', border: '1px solid rgba(56,189,248,0.25)', borderRadius: '14px', padding: '0.9rem 1rem', marginBottom: '1rem' }}>
              <div style={{ fontSize: '0.9rem', color: '#cbd5e1' }}>
                رقم البصمة على الجهاز: <strong style={{ color: '#38bdf8', fontSize: '1.1rem' }}>{quickLinkTarget.zk_user_id}</strong>
              </div>
              {quickLinkTarget.device_user_name && (
                <div style={{ fontSize: '0.85rem', color: '#94a3b8', marginTop: '0.25rem' }}>
                  الاسم المسجل على جهاز البصمة: <strong style={{ color: '#f8fafc' }}>{quickLinkTarget.device_user_name}</strong>
                </div>
              )}
            </div>

            {quickLinkError && (
              <div style={{ background: 'rgba(239,68,68,0.15)', border: '1px solid #ef4444', color: '#fca5a5', padding: '0.65rem 0.9rem', borderRadius: '10px', fontSize: '0.85rem', marginBottom: '0.9rem' }}>
                ⚠️ {quickLinkError}
              </div>
            )}

            <form onSubmit={handleQuickLinkSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <div>
                <label style={{ display: 'block', marginBottom: '0.35rem', fontSize: '0.85rem', fontWeight: 'bold', color: '#cbd5e1' }}>بحث عن الموظف:</label>
                <input
                  type="text"
                  className="input-field"
                  style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.6rem' }}
                  placeholder="اكتب اسم الموظف أو الكود لتسهيل الاختيار..."
                  value={quickLinkSearch}
                  onChange={(e) => setQuickLinkSearch(e.target.value)}
                />
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '0.35rem', fontSize: '0.85rem', fontWeight: 'bold', color: '#cbd5e1' }}>اختر الموظف في البرنامج:</label>
                <select
                  className="input-field"
                  style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }}
                  value={quickLinkRepId}
                  onChange={(e) => setQuickLinkRepId(e.target.value)}
                  required
                >
                  <option value="">-- اختر الموظف / المندوب / السائق --</option>
                  {representatives
                    .filter(r => {
                      if (!quickLinkSearch.trim()) return true;
                      const q = quickLinkSearch.trim().toLowerCase();
                      return (r.name && r.name.toLowerCase().includes(q)) || (r.code && r.code.toLowerCase().includes(q));
                    })
                    .map(r => (
                      <option key={r.id} value={r.id}>
                        {r.name} ({r.code}){r.zk_user_id ? ` [مربوط حالياً: ${r.zk_user_id}]` : ''}
                      </option>
                    ))}
                </select>
              </div>

              <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.4rem' }}>
                <button type="submit" disabled={quickLinkSaving} className="btn btn-primary" style={{ flex: 1, padding: '0.75rem', fontWeight: 'bold', background: '#0284c7' }}>
                  {quickLinkSaving ? '⏳ جاري الحفظ...' : '💾 حفظ الربط وتحديث السجلات'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => setQuickLinkTarget(null)} style={{ padding: '0.75rem 1.25rem' }}>إلغاء</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 4: Unified Bulk ZK Mapping Table */}
      {showMappingModal && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(15,23,42,0.85)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1100, padding: '1rem' }}>
          <div style={{ background: 'linear-gradient(145deg, #1e293b 0%, #0f172a 100%)', borderRadius: '24px', maxWidth: '880px', width: '100%', maxHeight: '90vh', display: 'flex', flexDirection: 'column', padding: '1.75rem', border: '1px solid rgba(245,158,11,0.35)', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.65)', direction: 'rtl', color: '#f8fafc' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', borderBottom: '1px solid #334155', paddingBottom: '0.75rem' }}>
              <div>
                <h3 style={{ margin: 0, fontWeight: '800', color: '#fbbf24' }}>🔗 ربط أكواد جهاز البصمة بالموظفين في البرنامج</h3>
                <div style={{ fontSize: '0.82rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                  اختر الموظف المقابل لكل رقم بصمة — يتم الحفظ فوراً وتحديث جميع بصماته بدون تعديل جهاز البصمة نفسه
                </div>
              </div>
              <button onClick={() => setShowMappingModal(false)} style={{ background: 'none', border: 'none', fontSize: '1.4rem', color: '#94a3b8', cursor: 'pointer' }}>✕</button>
            </div>

            <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', marginBottom: '1rem', alignItems: 'center' }}>
              <button
                type="button"
                onClick={() => setMappingFilter('unmapped')}
                style={{
                  padding: '0.45rem 0.9rem', borderRadius: '10px', border: 'none', cursor: 'pointer', fontWeight: 'bold', fontSize: '0.85rem',
                  background: mappingFilter === 'unmapped' ? '#f59e0b' : '#334155',
                  color: mappingFilter === 'unmapped' ? '#0f172a' : '#cbd5e1'
                }}
              >
                ⏳ غير مربوطين ({zkMappings.filter(m => !m.rep_id).length})
              </button>
              <button
                type="button"
                onClick={() => setMappingFilter('all')}
                style={{
                  padding: '0.45rem 0.9rem', borderRadius: '10px', border: 'none', cursor: 'pointer', fontWeight: 'bold', fontSize: '0.85rem',
                  background: mappingFilter === 'all' ? '#38bdf8' : '#334155',
                  color: mappingFilter === 'all' ? '#0f172a' : '#cbd5e1'
                }}
              >
                📋 الكل ({zkMappings.length})
              </button>
              <input
                type="text"
                className="input-field"
                placeholder="🔍 ابحث برقم البصمة أو الاسم..."
                value={mappingSearch}
                onChange={(e) => setMappingSearch(e.target.value)}
                style={{ flex: 1, minWidth: '200px', background: '#0f172a', color: '#f8fafc', padding: '0.5rem 0.75rem' }}
              />
            </div>

            <div style={{ overflowY: 'auto', flex: 1, borderRadius: '12px', border: '1px solid #334155' }}>
              {mappingLoading ? (
                <div style={{ padding: '2.5rem', textAlign: 'center', color: '#94a3b8' }}>جاري تحميل أكواد البصمة... ⏳</div>
              ) : (() => {
                const list = zkMappings.filter(m => {
                  if (mappingFilter === 'unmapped' && m.rep_id) return false;
                  if (mappingSearch.trim()) {
                    const q = mappingSearch.trim().toLowerCase();
                    return (
                      String(m.zk_user_id).toLowerCase().includes(q) ||
                      (m.device_user_name && m.device_user_name.toLowerCase().includes(q)) ||
                      (m.rep_name && m.rep_name.toLowerCase().includes(q))
                    );
                  }
                  return true;
                });

                if (list.length === 0) {
                  return (
                    <div style={{ padding: '2.5rem', textAlign: 'center', color: '#94a3b8' }}>
                      {mappingFilter === 'unmapped' ? '✅ جميع أرقام البصمة مربوطة بموظفين حالياً!' : 'لا توجد نتائج مطابقة للبحث'}
                    </div>
                  );
                }

                return (
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.88rem' }}>
                    <thead>
                      <tr style={{ background: '#1e293b', color: '#cbd5e1', borderBottom: '1px solid #334155' }}>
                        <th style={{ padding: '0.75rem', textAlign: 'center' }}>رقم البصمة</th>
                        <th style={{ padding: '0.75rem', textAlign: 'right' }}>الاسم على جهاز البصمة</th>
                        <th style={{ padding: '0.75rem', textAlign: 'center' }}>البصمات</th>
                        <th style={{ padding: '0.75rem', textAlign: 'right' }}>الموظف المقابل في البرنامج</th>
                        <th style={{ padding: '0.75rem', textAlign: 'center' }}>إجراء</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.map(m => (
                        <tr key={m.zk_user_id} style={{ borderBottom: '1px solid #334155' }}>
                          <td style={{ padding: '0.65rem', textAlign: 'center', fontWeight: '900', color: '#38bdf8' }}>{m.zk_user_id}</td>
                          <td style={{ padding: '0.65rem', textAlign: 'right', color: '#e2e8f0' }}>{m.device_user_name || '—'}</td>
                          <td style={{ padding: '0.65rem', textAlign: 'center', color: '#94a3b8' }}>{m.logs_count || 0}</td>
                          <td style={{ padding: '0.65rem' }}>
                            <select
                              className="input-field"
                              disabled={mappingSavingId === m.zk_user_id}
                              value={m.rep_id || ''}
                              onChange={(e) => handleTableMapChange(m.zk_user_id, e.target.value)}
                              style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.45rem 0.6rem' }}
                            >
                              <option value="">-- غير مربوط (اختر موظفاً) --</option>
                              {representatives.map(r => (
                                <option key={r.id} value={r.id}>
                                  {r.name} ({r.code})
                                </option>
                              ))}
                            </select>
                          </td>
                          <td style={{ padding: '0.65rem', textAlign: 'center' }}>
                            {mappingSavingId === m.zk_user_id ? (
                              <span style={{ color: '#fbbf24', fontSize: '0.8rem' }}>⏳ جاري الحفظ</span>
                            ) : m.rep_id && m.linked_by === 'zk_user_id' ? (
                              <button
                                type="button"
                                onClick={() => handleTableMapChange(m.zk_user_id, '')}
                                style={{ background: 'rgba(239,68,68,0.15)', color: '#f87171', border: '1px solid rgba(239,68,68,0.3)', padding: '0.3rem 0.6rem', borderRadius: '8px', fontSize: '0.78rem', cursor: 'pointer', fontWeight: 'bold' }}
                              >
                                فك الربط
                              </button>
                            ) : (
                              <span style={{ fontSize: '0.78rem', color: m.rep_id ? '#4ade80' : '#94a3b8' }}>
                                {m.rep_id ? '✅ مطابق بالكود' : 'بانتظار الربط'}
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* MODAL: Employee Attendance Schedules (Check-in only vs Check-in + Check-out) */}
      {showScheduleModal && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(15,23,42,0.85)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1120, padding: '1rem' }}>
          <div style={{ background: 'linear-gradient(145deg, #1e293b 0%, #0f172a 100%)', borderRadius: '24px', maxWidth: '960px', width: '100%', maxHeight: '90vh', display: 'flex', flexDirection: 'column', padding: '1.75rem', border: '1px solid rgba(255,255,255,0.12)', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.65)', direction: 'rtl', color: '#f8fafc' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.9rem', borderBottom: '1px solid #334155', paddingBottom: '0.75rem' }}>
              <div>
                <h3 style={{ margin: 0, fontWeight: '800' }}>⏰ تحديد مواعيد الحضور والانصراف لكل موظف</h3>
                <span style={{ fontSize: '0.82rem', color: '#94a3b8' }}>
                  حدد من يُحسب له الحضور فقط ومن يُحسب له الحضور والانصراف، مع موعد العمل الرسمي وفترة السماح. حفظ أي موظف يعيد حساب سجلاته تلقائياً.
                </span>
              </div>
              <button onClick={() => setShowScheduleModal(false)} style={{ background: 'none', border: 'none', fontSize: '1.5rem', color: '#94a3b8', cursor: 'pointer' }}>✕</button>
            </div>

            {scheduleNotice && (
              <div style={{ background: scheduleNotice.ok ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)', border: `1px solid ${scheduleNotice.ok ? '#10b981' : '#ef4444'}`, color: scheduleNotice.ok ? '#86efac' : '#fca5a5', padding: '0.65rem 0.9rem', borderRadius: '10px', fontSize: '0.85rem', fontWeight: 'bold', marginBottom: '0.85rem' }}>
                {scheduleNotice.ok ? '✅' : '⚠️'} {scheduleNotice.text}
              </div>
            )}

            <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', alignItems: 'center', marginBottom: '1rem' }}>
              <button
                type="button"
                onClick={() => setScheduleFilter('all')}
                style={{ padding: '0.45rem 0.9rem', borderRadius: '10px', border: 'none', fontWeight: 'bold', cursor: 'pointer', background: scheduleFilter === 'all' ? '#2563eb' : '#334155', color: '#fff' }}
              >
                الكل ({representatives.length})
              </button>
              <button
                type="button"
                onClick={() => setScheduleFilter('checkin_only')}
                style={{ padding: '0.45rem 0.9rem', borderRadius: '10px', border: 'none', fontWeight: 'bold', cursor: 'pointer', background: scheduleFilter === 'checkin_only' ? '#0284c7' : '#334155', color: '#fff' }}
              >
                حضور فقط ({representatives.filter(r => (r.attendance_mode || 'checkin_only') === 'checkin_only').length})
              </button>
              <button
                type="button"
                onClick={() => setScheduleFilter('checkin_checkout')}
                style={{ padding: '0.45rem 0.9rem', borderRadius: '10px', border: 'none', fontWeight: 'bold', cursor: 'pointer', background: scheduleFilter === 'checkin_checkout' ? '#059669' : '#334155', color: '#fff' }}
              >
                حضور وانصراف ({representatives.filter(r => r.attendance_mode === 'checkin_checkout').length})
              </button>
              <input
                type="text"
                className="input-field"
                placeholder="🔍 ابحث باسم الموظف أو الكود..."
                value={scheduleSearch}
                onChange={(e) => setScheduleSearch(e.target.value)}
                style={{ flex: 1, minWidth: '180px', background: '#0f172a', color: '#f8fafc', padding: '0.45rem 0.75rem' }}
              />
            </div>

            <div style={{ overflowY: 'auto', flex: 1, border: '1px solid #334155', borderRadius: '14px' }}>
              {(() => {
                const q = scheduleSearch.trim().toLowerCase();
                const list = representatives.filter(r => {
                  const mode = r.attendance_mode || 'checkin_only';
                  if (scheduleFilter !== 'all' && mode !== scheduleFilter) return false;
                  if (!q) return true;
                  return (
                    (r.name && r.name.toLowerCase().includes(q)) ||
                    (r.code && String(r.code).toLowerCase().includes(q)) ||
                    (r.zk_user_id && String(r.zk_user_id).toLowerCase().includes(q))
                  );
                });

                if (list.length === 0) {
                  return <div style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>لا يوجد موظفون مطابقون للبحث.</div>;
                }

                return (
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.86rem' }}>
                    <thead>
                      <tr style={{ background: '#1e293b', color: '#cbd5e1', borderBottom: '1px solid #334155', position: 'sticky', top: 0 }}>
                        <th style={{ padding: '0.75rem', textAlign: 'right' }}>الموظف</th>
                        <th style={{ padding: '0.75rem', textAlign: 'center' }}>نظام المحاسبة</th>
                        <th style={{ padding: '0.75rem', textAlign: 'center' }}>موعد الحضور</th>
                        <th style={{ padding: '0.75rem', textAlign: 'center' }}>موعد الانصراف</th>
                        <th style={{ padding: '0.75rem', textAlign: 'center' }}>سماح (دقيقة)</th>
                        <th style={{ padding: '0.75rem', textAlign: 'center' }}>حفظ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.map(r => {
                        const draft = getRepScheduleDraft(r);
                        const isCheckout = draft.attendance_mode === 'checkin_checkout';
                        const isDirty = Boolean(scheduleDrafts[r.id]);
                        return (
                          <tr key={r.id} style={{ borderBottom: '1px solid #334155', background: isDirty ? 'rgba(56,189,248,0.06)' : 'transparent' }}>
                            <td style={{ padding: '0.65rem', textAlign: 'right' }}>
                              <div style={{ fontWeight: '800', color: '#f8fafc' }}>{r.name}</div>
                              <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
                                كود: {r.code}{r.zk_user_id ? ` | بصمة: ${r.zk_user_id}` : ''}
                              </div>
                            </td>
                            <td style={{ padding: '0.65rem', textAlign: 'center' }}>
                              <select
                                className="input-field"
                                value={draft.attendance_mode}
                                onChange={(e) => updateRepScheduleDraft(r, { attendance_mode: e.target.value })}
                                style={{ background: '#0f172a', color: '#f8fafc', padding: '0.4rem 0.55rem', minWidth: '140px' }}
                              >
                                <option value="checkin_only">حضور فقط</option>
                                <option value="checkin_checkout">حضور وانصراف</option>
                              </select>
                            </td>
                            <td style={{ padding: '0.65rem', textAlign: 'center' }}>
                              <input
                                type="time"
                                className="input-field"
                                value={draft.work_start_time}
                                onChange={(e) => updateRepScheduleDraft(r, { work_start_time: e.target.value })}
                                style={{ background: '#0f172a', color: '#f8fafc', padding: '0.35rem 0.5rem' }}
                              />
                            </td>
                            <td style={{ padding: '0.65rem', textAlign: 'center' }}>
                              <input
                                type="time"
                                className="input-field"
                                disabled={!isCheckout}
                                value={draft.work_end_time}
                                onChange={(e) => updateRepScheduleDraft(r, { work_end_time: e.target.value })}
                                style={{
                                  background: isCheckout ? '#0f172a' : '#1e293b',
                                  color: isCheckout ? '#f8fafc' : '#64748b',
                                  padding: '0.35rem 0.5rem',
                                  opacity: isCheckout ? 1 : 0.6
                                }}
                              />
                            </td>
                            <td style={{ padding: '0.65rem', textAlign: 'center' }}>
                              <input
                                type="number"
                                min="0"
                                max="180"
                                className="input-field"
                                value={draft.grace_minutes}
                                onChange={(e) => updateRepScheduleDraft(r, { grace_minutes: e.target.value })}
                                style={{ background: '#0f172a', color: '#f8fafc', padding: '0.35rem 0.5rem', width: '75px', textAlign: 'center' }}
                              />
                            </td>
                            <td style={{ padding: '0.65rem', textAlign: 'center' }}>
                              <button
                                type="button"
                                disabled={scheduleSavingId === r.id}
                                onClick={() => handleSaveEmployeeSchedule(r)}
                                style={{
                                  padding: '0.4rem 0.85rem',
                                  borderRadius: '8px',
                                  border: 'none',
                                  fontWeight: '800',
                                  cursor: 'pointer',
                                  background: isDirty ? '#10b981' : '#334155',
                                  color: '#ffffff',
                                  fontSize: '0.8rem'
                                }}
                              >
                                {scheduleSavingId === r.id ? '⏳' : '💾 حفظ'}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* MODAL: Shift Biometric Clock Offset */}
      {showShiftModal && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(15,23,42,0.85)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1130, padding: '1rem' }}>
          <div style={{ background: 'linear-gradient(145deg, #1e293b 0%, #0f172a 100%)', borderRadius: '24px', maxWidth: '520px', width: '100%', padding: '1.75rem', border: '1px solid rgba(255,255,255,0.12)', boxShadow: '0 25px 50px -12px rgba(0,0,0,0.65)', direction: 'rtl', color: '#f8fafc' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', borderBottom: '1px solid #334155', paddingBottom: '0.75rem' }}>
              <h3 style={{ margin: 0, fontWeight: '800' }}>🛠️ تصحيح فرق ساعة البصمة للسجلات</h3>
              <button onClick={() => setShowShiftModal(false)} style={{ background: 'none', border: 'none', fontSize: '1.5rem', color: '#94a3b8', cursor: 'pointer' }}>✕</button>
            </div>

            <p style={{ margin: '0 0 1rem 0', fontSize: '0.86rem', color: '#cbd5e1', lineHeight: 1.6 }}>
              استخدم هذه الأداة إذا كانت سجلات جهاز البصمة مسجلة بتوقيت <strong style={{ color: '#fbbf24' }}>م (مساءً)</strong> بدلاً من <strong style={{ color: '#4ade80' }}>ص (صباحاً)</strong> لتعديل السجلات المخزنة وإعادة احتساب التأخير تلقائياً.
            </p>

            {shiftError && (
              <div style={{ background: 'rgba(239,68,68,0.15)', border: '1px solid #ef4444', color: '#fca5a5', padding: '0.6rem 0.9rem', borderRadius: '10px', fontSize: '0.85rem', marginBottom: '0.9rem' }}>
                ⚠️ {shiftError}
              </div>
            )}

            <form onSubmit={handleApplyShiftHours} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div>
                <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>عدد ساعات التعديل (مثال: -12 لتقليل 12 ساعة):</label>
                <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.5rem', flexWrap: 'wrap' }}>
                  {['-12', '-14', '-2', '+12'].map(preset => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setShiftHoursOffset(preset)}
                      style={{
                        padding: '0.4rem 0.85rem',
                        borderRadius: '8px',
                        border: 'none',
                        fontWeight: 'bold',
                        cursor: 'pointer',
                        background: String(shiftHoursOffset) === preset ? '#2563eb' : '#334155',
                        color: '#fff',
                        fontSize: '0.82rem'
                      }}
                    >
                      {preset} ساعة
                    </button>
                  ))}
                </div>
                <input
                  type="number"
                  step="0.5"
                  className="input-field"
                  value={shiftHoursOffset}
                  onChange={(e) => setShiftHoursOffset(e.target.value)}
                  style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }}
                  required
                />
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>نطاق التطبيق:</label>
                <select
                  className="input-field"
                  value={shiftDateScope}
                  onChange={(e) => setShiftDateScope(e.target.value)}
                  style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }}
                >
                  <option value="all">جميع سجلات البصمة المخزنة</option>
                  {dateFilter && <option value="filtered">سجلات يوم {dateFilter} فقط</option>}
                </select>
              </div>

              {filteredLogs.length > 0 && !isNaN(Number(shiftHoursOffset)) && Number(shiftHoursOffset) !== 0 && (
                <div style={{ background: 'rgba(14,165,233,0.08)', border: '1px solid rgba(14,165,233,0.3)', borderRadius: '12px', padding: '0.75rem 0.9rem', fontSize: '0.83rem' }}>
                  <div style={{ color: '#38bdf8', fontWeight: 'bold', marginBottom: '0.3rem' }}>معاينة على أحدث بصمة ظاهرة:</div>
                  {(() => {
                    const sample = filteredLogs[0];
                    const oldDt = new Date(sample.check_in || sample.check_out);
                    const newDt = new Date(oldDt.getTime() + Number(shiftHoursOffset) * 3600000);
                    return (
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <span style={{ color: '#fca5a5' }}>قبل: {oldDt.toLocaleString('ar-EG', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })}</span>
                        <span style={{ color: '#4ade80', fontWeight: 'bold' }}>بعد: {newDt.toLocaleString('ar-EG', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })}</span>
                      </div>
                    );
                  })()}
                </div>
              )}

              <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.4rem', flexWrap: 'wrap' }}>
                <button type="submit" disabled={shiftSaving} className="btn btn-primary" style={{ flex: 1, padding: '0.75rem', fontWeight: 'bold', background: '#e11d48' }}>
                  {shiftSaving ? 'جاري التنفيذ...' : 'تطبيق التصحيح وإعادة الحساب'}
                </button>
                <button type="button" disabled={shiftSaving} onClick={handleClearPhantomCheckouts} className="btn btn-secondary" style={{ padding: '0.75rem 1rem', fontWeight: 'bold', background: '#0f766e', color: '#fff', border: 'none' }}>
                  🧹 مسح انصراف مكرر (+12 س)
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => setShowShiftModal(false)} style={{ padding: '0.75rem 1.25rem' }}>إلغاء</button>
              </div>
            </form>
          </div>
        </div>
      )}

    </div>
  );
}
