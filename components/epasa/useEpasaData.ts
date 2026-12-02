'use client';

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { format, isWeekend, addDays, subDays, getDay } from 'date-fns';
import {
  Sede,
  Operatore,
  Appointment,
  GiornoChiuso,
  DayAvailability,
  TIME_SLOTS_IMOLA,
  IMOLA_SPECIAL_SLOTS,
  MILECE_START_TIME,
  getTimeSlotsForSede,
  getOperatorsForSedeId,
  dateStrToLocal,
  isBorgoWorkingDay,
  isMileceWorkingDay,
  isMileceTimeBlocked as checkMileceTimeBlocked,
  isDateIn2027OrLater,
  isMileceAfternoonWorkingDay,
  isLoredanaAfternoonWorkingDay,
  isLoredanaAfternoonBlocked,
  isLoredanaAfternoonEmpty,
  SSE_RELOAD_DEBOUNCE,
  LOCAL_MUTATION_WINDOW,
} from './types';

export function useEpasaData() {
  const [sedi, setSedi]                       = useState<Sede[]>([]);
  const [operatori, setOperatori]             = useState<Operatore[]>([]);
  const [selectedSede, setSelectedSede]       = useState<Sede | null>(null);
  const [allAppointments, setAllAppointments] = useState<Appointment[]>([]);
  const [giorniChiusi, setGiorniChiusi]       = useState<GiornoChiuso[]>([]);
  const [loading, setLoading]                 = useState(true);
  const [realtimeFlash, setRealtimeFlash]     = useState(false);

  const sediRef            = useRef<Sede[]>([]);
  const sseReloadTimerRef  = useRef<NodeJS.Timeout | null>(null);
  const localMutationAtRef = useRef<number>(0);
  const loadedRangeRef     = useRef<{ from: string; to: string } | null>(null);
  const fetchingRangeRef   = useRef<boolean>(false);

  useEffect(() => { sediRef.current = sedi; }, [sedi]);

  const markLocalMutation = useCallback(() => {
    localMutationAtRef.current = Date.now();
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const today = new Date();
      const from = format(subDays(today, 60), 'yyyy-MM-dd');
      const to   = format(addDays(today, 210), 'yyyy-MM-dd');
      loadedRangeRef.current = { from, to };

      const [sediRes, opRes, appRes, gcRes] = await Promise.all([
        fetch('/api/epasa/sedi'),
        fetch('/api/epasa/operatori'),
        fetch(`/api/epasa/appuntamenti?from=${from}&to=${to}`),
        fetch('/api/epasa/giorni-chiusi'),
      ]);
      const [sediData, opData, appData, gcData] = await Promise.all([
        sediRes.json(),
        opRes.json(),
        appRes.json(),
        gcRes.json(),
      ]);
      if (sediData) setSedi(sediData);
      if (opData)   setOperatori(opData);
      if (appData)  setAllAppointments(appData);
      if (gcData && Array.isArray(gcData)) setGiorniChiusi(gcData);
    } catch (e) {
      console.error('Errore caricamento dati:', e);
    } finally {
      setLoading(false);
    }
  }, []);

  const ensureDateRangeLoaded = useCallback(async (minDate: Date, maxDate: Date) => {
    const range = loadedRangeRef.current;
    if (!range || fetchingRangeRef.current) return;
    const minStr = format(minDate, 'yyyy-MM-dd');
    const maxStr = format(maxDate, 'yyyy-MM-dd');
    if (minStr >= range.from && maxStr <= range.to) return;

    const newFrom = minStr < range.from ? format(subDays(minDate, 60), 'yyyy-MM-dd') : range.from;
    const newTo   = maxStr > range.to   ? format(addDays(maxDate, 90), 'yyyy-MM-dd') : range.to;

    fetchingRangeRef.current = true;
    try {
      const fetches: Promise<Appointment[]>[] = [];
      if (newFrom < range.from) {
        fetches.push(fetch(`/api/epasa/appuntamenti?from=${newFrom}&to=${range.from}`).then(r => r.json()));
      }
      if (newTo > range.to) {
        fetches.push(fetch(`/api/epasa/appuntamenti?from=${range.to}&to=${newTo}`).then(r => r.json()));
      }
      const chunks = await Promise.all(fetches);
      loadedRangeRef.current = { from: newFrom, to: newTo };
      const incoming = chunks.flat().filter(Boolean);
      if (incoming.length > 0) {
        setAllAppointments(prev => {
          const map = new Map<string, Appointment>();
          for (const a of prev) map.set(a.id, a);
          for (const a of incoming) map.set(a.id, a);
          return Array.from(map.values());
        });
      }
    } catch { /* ignore */ }
    finally {
      fetchingRangeRef.current = false;
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Default to Imola sede
  useEffect(() => {
    if (sedi.length > 0 && !selectedSede) {
      const imola = sedi.find(s => s.id === 'imola');
      setSelectedSede(imola || sedi[0]);
    }
  }, [sedi, selectedSede]);

  // Realtime SSE
  useEffect(() => {
    const es = new EventSource('/api/epasa/events');
    es.addEventListener('update', () => {
      if (Date.now() - localMutationAtRef.current < LOCAL_MUTATION_WINDOW) return;
      if (sseReloadTimerRef.current) clearTimeout(sseReloadTimerRef.current);
      sseReloadTimerRef.current = setTimeout(async () => {
        try {
          const range = loadedRangeRef.current;
          const appUrl = range
            ? `/api/epasa/appuntamenti?from=${range.from}&to=${range.to}`
            : '/api/epasa/appuntamenti';
          const [appRes, gcRes] = await Promise.all([
            fetch(appUrl),
            fetch('/api/epasa/giorni-chiusi'),
          ]);
          const [appData, gcData] = await Promise.all([appRes.json(), gcRes.json()]);
          if (appData) setAllAppointments(appData);
          if (gcData && Array.isArray(gcData)) setGiorniChiusi(gcData);
          setRealtimeFlash(true);
          setTimeout(() => setRealtimeFlash(false), 1500);
        } catch { }
      }, SSE_RELOAD_DEBOUNCE);
    });
    es.onerror = () => {};
    return () => {
      es.close();
      if (sseReloadTimerRef.current) clearTimeout(sseReloadTimerRef.current);
    };
  }, []);

  const currentTimeSlots = useMemo(() => {
    return selectedSede ? getTimeSlotsForSede(selectedSede.id) : TIME_SLOTS_IMOLA;
  }, [selectedSede]);

  const getTimeSlotsForDay = useCallback((day: Date | string) => {
    return selectedSede ? getTimeSlotsForSede(selectedSede.id, day) : TIME_SLOTS_IMOLA;
  }, [selectedSede]);

  const isMileceTimeBlocked = useCallback((operator: string, day: Date, time: string) => {
    return checkMileceTimeBlocked(operator, day, time);
  }, []);

  const isLoredanaBlocked = useCallback((operator: string, day: Date, time: string, sedeId?: string) => {
    const sId = sedeId || selectedSede?.id;
    return isLoredanaAfternoonBlocked(operator, day, time, sId);
  }, [selectedSede]);

  const isSedeOperatorDayClosed = useCallback((sedeId: string, operator: string, day: Date) => {
    if (isWeekend(day)) return true;
    if (sedeId === 'cspt')  return getDay(day) !== 1;
    if (sedeId === 'borgo') return !isBorgoWorkingDay(day);
    if (sedeId === 'imola' && operator === 'MILECE') return !isMileceWorkingDay(day);
    return false;
  }, []);

  const giorniChiusiSet = useMemo(() => {
    const set = new Set<string>();
    for (const g of giorniChiusi) {
      set.add(`${g.data}|${g.operatore_id ?? '*'}`);
    }
    return set;
  }, [giorniChiusi]);

  const isGiornoChiuso = useCallback((dateStr: string, operatoreId: string) => {
    return giorniChiusiSet.has(`${dateStr}|*`) || giorniChiusiSet.has(`${dateStr}|${operatoreId}`);
  }, [giorniChiusiSet]);

  // Pre-indicizzazione O(1) per la sede selezionata
  const prevByDateRef = useRef<Map<string, Appointment[]>>(new Map());
  const { appointmentsBySlot, appointmentsByDayOp, appointmentsByDate } = useMemo(() => {
    const bySlot = new Map<string, Appointment[]>();
    const byDayOp = new Map<string, Appointment[]>();
    const byDateRaw = new Map<string, Appointment[]>();
    const sedeId = selectedSede?.id;
    if (sedeId) {
      for (const a of allAppointments) {
        if (a.sede_id !== sedeId) continue;

        const slotKey = `${a.data}|${a.operatore_id}|${a.ora}`;
        const slotArr = bySlot.get(slotKey);
        if (slotArr) slotArr.push(a);
        else bySlot.set(slotKey, [a]);

        const dayOpKey = `${a.data}|${a.operatore_id}`;
        const dayOpArr = byDayOp.get(dayOpKey);
        if (dayOpArr) dayOpArr.push(a);
        else byDayOp.set(dayOpKey, [a]);

        const dateArr = byDateRaw.get(a.data);
        if (dateArr) dateArr.push(a);
        else byDateRaw.set(a.data, [a]);
      }
    }

    // Preserva i riferimenti agli array per le date non modificate (per React.memo su EpasaDayBlock)
    const byDate = new Map<string, Appointment[]>();
    const prevMap = prevByDateRef.current;
    byDateRaw.forEach((arr, dateKey) => {
      const prevArr = prevMap.get(dateKey);
      if (prevArr && prevArr.length === arr.length && prevArr.every((item, idx) => item === arr[idx])) {
        byDate.set(dateKey, prevArr);
      } else {
        byDate.set(dateKey, arr);
      }
    });
    prevByDateRef.current = byDate;

    return { appointmentsBySlot: bySlot, appointmentsByDayOp: byDayOp, appointmentsByDate: byDate };
  }, [allAppointments, selectedSede]);

  const getUffChiusoApts = useCallback((dateStr: string, time: string, operatoreId: string): Appointment[] => {
    const s = appointmentsBySlot.get(`${dateStr}|${operatoreId}|${time}`);
    if (!s || s.length === 0) return [];
    return s.filter(a => a.cliente.trim().toUpperCase() === 'UFF CHIUSO');
  }, [appointmentsBySlot]);

  const isUffChiusoSlot = useCallback((dateStr: string, time: string, operatoreId: string): boolean => {
    const s = appointmentsBySlot.get(`${dateStr}|${operatoreId}|${time}`);
    return !!s && s.length > 0 && s.every(a => a.cliente.trim().toUpperCase() === 'UFF CHIUSO');
  }, [appointmentsBySlot]);

  const getRealAppointmentsCount = useCallback((dateStr: string, operatoreId: string) => {
    const dayApts = appointmentsByDayOp.get(`${dateStr}|${operatoreId}`);
    if (!dayApts) return 0;
    let count = 0;
    for (const a of dayApts) {
      if (a.cliente.trim().toUpperCase() !== 'UFF CHIUSO') count++;
    }
    return count;
  }, [appointmentsByDayOp]);

  const getUffChiusoSlotsCount = useCallback((dateStr: string, operatoreId: string) => {
    if (!selectedSede) return 0;
    const slots = getTimeSlotsForSede(selectedSede.id, dateStr);
    let count = 0;
    for (const t of slots) {
      if (isUffChiusoSlot(dateStr, t, operatoreId)) count++;
    }
    return count;
  }, [selectedSede, isUffChiusoSlot]);

  const getAppointmentsForSlot = useCallback((date: string, time: string, operator: string) => {
    return appointmentsBySlot.get(`${date}|${operator}|${time}`) ?? [];
  }, [appointmentsBySlot]);

  const getDayAvailability = useCallback((date: string, operator: string): DayAvailability => {
    if (!selectedSede) return 'free';
    const dateObj = dateStrToLocal(date);
    if (isSedeOperatorDayClosed(selectedSede.id, operator, dateObj)) return 'closed';
    if (isGiornoChiuso(date, operator)) return 'closed';
    const slots = getTimeSlotsForSede(selectedSede.id, dateObj);
    const timeBlockedCount = slots.filter(t => 
      isMileceTimeBlocked(operator, dateObj, t) ||
      isLoredanaBlocked(operator, dateObj, t, selectedSede.id)
    ).length;
    const specialSlotCount = (selectedSede.id === 'imola' && operator !== 'MILECE')
      ? slots.filter(t => IMOLA_SPECIAL_SLOTS.includes(t)).length : 0;
    const totalSlots    = slots.length - timeBlockedCount - specialSlotCount;
    const occupiedSlots = getRealAppointmentsCount(date, operator) + getUffChiusoSlotsCount(date, operator);
    if (totalSlots <= 0)             return 'closed';
    if (occupiedSlots === 0)         return 'free';
    if (occupiedSlots >= totalSlots) return 'full';
    return 'partial';
  }, [selectedSede, isSedeOperatorDayClosed, isGiornoChiuso, isMileceTimeBlocked, isLoredanaBlocked, getRealAppointmentsCount, getUffChiusoSlotsCount]);

  const getFirstAvailableDay = useCallback((operator: string): string | null => {
    if (!selectedSede) return null;
    const today = new Date();
    for (let i = 0; i < 180; i++) {
      const d = addDays(today, i);
      if (isWeekend(d)) continue;
      if (isSedeOperatorDayClosed(selectedSede.id, operator, d)) continue;
      const s = format(d, 'yyyy-MM-dd');
      if (isGiornoChiuso(s, operator)) continue;
      const av = getDayAvailability(s, operator);
      if (av === 'free' || av === 'partial') return s;
    }
    return null;
  }, [selectedSede, isSedeOperatorDayClosed, isGiornoChiuso, getDayAvailability]);

  const operatorsInSede = useMemo(() => {
    if (!selectedSede) return [];
    return getOperatorsForSedeId(selectedSede.id, operatori.map(op => op.id).sort());
  }, [selectedSede, operatori]);

  const getSedeOrariLabel = useCallback((date?: Date) => {
    if (!selectedSede) return '';
    if (selectedSede.id === 'cspt')  return 'Lunedì 14:00-16:30';
    if (selectedSede.id === 'borgo') return 'Martedì (sett. 2 e 3) 9:00-11:30';
    if (date) {
      if (isLoredanaAfternoonWorkingDay(date)) {
        return '8:00-12:00 / 14:00-18:00';
      }
      if (isMileceAfternoonWorkingDay(date)) {
        return '8:00-12:00 / 14:00-16:00';
      }
    }
    return '8:00-12:00';
  }, [selectedSede]);

  // Mutations
  const handleCreateAppointment = useCallback(async (data: any) => {
    const tempId = `__optimistic_${Date.now()}`;
    markLocalMutation();
    setAllAppointments(prev => [...prev, { ...data, id: tempId }]);
    try {
      const res = await fetch('/api/epasa/appuntamenti', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      if (!res.ok) throw new Error();
      const newApt: Appointment = await res.json();
      setAllAppointments(prev => prev.map(a => a.id === tempId ? newApt : a));
    } catch {
      setAllAppointments(prev => prev.filter(a => a.id !== tempId));
      alert("Errore durante la creazione dell'appuntamento");
    }
  }, [markLocalMutation]);

  const handleUpdateAppointment = useCallback(async (id: string, data: any) => {
    markLocalMutation();
    setAllAppointments(prev => prev.map(a => a.id === id ? { ...a, ...data } : a));
    try {
      const res = await fetch(`/api/epasa/appuntamenti/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      if (!res.ok) throw new Error();
      const updated: Appointment = await res.json();
      setAllAppointments(prev => prev.map(a => a.id === id ? updated : a));
    } catch {
      try {
        const res = await fetch('/api/epasa/appuntamenti');
        const d = await res.json();
        if (d) setAllAppointments(d);
      } catch { }
      alert("Errore durante l'aggiornamento dell'appuntamento");
    }
  }, [markLocalMutation]);

  const handleDeleteAppointment = useCallback(async (id: string) => {
    const snapshot = allAppointments.find(a => a.id === id);
    markLocalMutation();
    setAllAppointments(prev => prev.filter(a => a.id !== id));
    try {
      const res = await fetch(`/api/epasa/appuntamenti/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error();
    } catch {
      if (snapshot) setAllAppointments(prev => [...prev, snapshot]);
      alert("Errore durante l'eliminazione dell'appuntamento");
    }
  }, [allAppointments, markLocalMutation]);

  const handleEditModeSlotClick = useCallback(async (dateStr: string, time: string, operator: string) => {
    if (!selectedSede) return;
    const slotApts = appointmentsBySlot.get(`${dateStr}|${operator}|${time}`) ?? [];
    const realApts = slotApts.filter(a => a.cliente.trim().toUpperCase() !== 'UFF CHIUSO');
    if (realApts.length > 0) return;

    const uffApts = slotApts.filter(a => a.cliente.trim().toUpperCase() === 'UFF CHIUSO');
    if (uffApts.length > 0) {
      const removedIds = new Set(uffApts.map(a => a.id));
      markLocalMutation();
      setAllAppointments(prev => prev.filter(a => !removedIds.has(a.id)));
      try {
        const responses = await Promise.all(
          uffApts.map(apt => fetch(`/api/epasa/appuntamenti/${apt.id}`, { method: 'DELETE' }))
        );
        if (responses.some(r => !r.ok)) throw new Error();
      } catch {
        await loadData();
        alert('Errore durante lo sblocco');
      }
    } else {
      const motivo = window.prompt('Motivo chiusura (es. Ferie, Formazione, ...):') ?? '';
      const tempId = `__optimistic_${Date.now()}`;
      markLocalMutation();
      setAllAppointments(prev => [
        ...prev,
        {
          id: tempId,
          sede_id: selectedSede.id,
          operatore_id: operator,
          data: dateStr,
          ora: time,
          cliente: 'UFF CHIUSO',
          mese: dateStr.substring(0, 7),
          note: motivo,
        },
      ]);
      try {
        const res = await fetch('/api/epasa/appuntamenti', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sede_id: selectedSede.id,
            operatore_id: operator,
            data: dateStr,
            ora: time,
            cliente: 'UFF CHIUSO',
            mese: dateStr.substring(0, 7),
            note: motivo,
          }),
        });
        if (!res.ok) throw new Error();
        const newApt: Appointment = await res.json();
        setAllAppointments(prev => prev.map(a => a.id === tempId ? newApt : a));
      } catch {
        setAllAppointments(prev => prev.filter(a => a.id !== tempId));
        alert('Errore durante il blocco');
      }
    }
  }, [selectedSede, appointmentsBySlot, markLocalMutation, loadData]);

  return {
    sedi,
    operatori,
    selectedSede,
    setSelectedSede,
    allAppointments,
    setAllAppointments,
    appointmentsByDate,
    giorniChiusi,
    loading,
    realtimeFlash,
    sediRef,
    currentTimeSlots,
    getTimeSlotsForDay,
    getTimeSlotsForSede,
    operatorsInSede,
    markLocalMutation,
    ensureDateRangeLoaded,
    isMileceTimeBlocked,
    isLoredanaAfternoonBlocked: isLoredanaBlocked,
    isSedeOperatorDayClosed,
    isGiornoChiuso,
    getUffChiusoApts,
    isUffChiusoSlot,
    getRealAppointmentsCount,
    getUffChiusoSlotsCount,
    getAppointmentsForSlot,
    getDayAvailability,
    getFirstAvailableDay,
    getSedeOrariLabel,
    handleCreateAppointment,
    handleUpdateAppointment,
    handleDeleteAppointment,
    handleEditModeSlotClick,
  };
}
