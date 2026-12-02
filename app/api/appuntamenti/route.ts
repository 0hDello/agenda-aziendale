import { NextResponse } from 'next/server';
import { query } from '@/lib/postgres';
import { format } from 'date-fns';
import { broadcast730Update } from '@/lib/sse';


export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const mese = searchParams.get('mese');
    const anno = searchParams.get('anno');
    const from = searchParams.get('from');
    const to = searchParams.get('to');
    const q = searchParams.get('q')?.trim();

    let sql = 'SELECT * FROM appuntamenti';
    const params: any[] = [];

    if (q) {
      sql += ` WHERE UPPER(TRIM(COALESCE(cliente, ''))) <> 'UFF CHIUSO' AND (
        COALESCE(cliente, '') ILIKE $1 OR COALESCE(note, '') ILIKE $1 OR data::text ILIKE $1
      ) ORDER BY data DESC, ora_inizio ASC LIMIT 50`;
      params.push(`%${q}%`);
    } else if (from && to) {
      sql += ' WHERE data >= $1 AND data <= $2 ORDER BY data, ora_inizio';
      params.push(from, to);
    } else if (mese && anno) {
      const m = parseInt(mese, 10);
      const y = parseInt(anno, 10);
      const start = `${y}-${String(m).padStart(2, '0')}-01`;
      const nextY = m === 12 ? y + 1 : y;
      const nextM = m === 12 ? 1 : m + 1;
      const end = `${nextY}-${String(nextM).padStart(2, '0')}-01`;
      sql += ` WHERE data >= $1 AND data < $2 ORDER BY data, ora_inizio`;
      params.push(start, end);
    } else {
      sql += ' ORDER BY data, ora_inizio';
    }

    const result = await query(sql, params);

    if (result.rows) {
      const normalized = result.rows.map(apt => ({
        ...apt,
        data: apt.data instanceof Date
          ? format(apt.data, 'yyyy-MM-dd')
          : (typeof apt.data === 'string' ? apt.data.split('T')[0] : apt.data),
        ora_inizio: typeof apt.ora_inizio === 'string'
          ? apt.ora_inizio.substring(0, 5)
          : apt.ora_inizio,
        ora_fine: typeof apt.ora_fine === 'string'
          ? apt.ora_fine.substring(0, 5)
          : apt.ora_fine,
      }));
      return NextResponse.json(normalized);
    }

    return NextResponse.json([]);
  } catch (error) {
    console.error('Errore caricamento appuntamenti:', error);
    return NextResponse.json({ error: 'Errore caricamento appuntamenti' }, { status: 500 });
  }
}


export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { persona_id, sede_id, data, ora_inizio, ora_fine, cliente, note, highlight } = body;

    if (!persona_id || !sede_id || !data || !ora_inizio || !ora_fine) {
      return NextResponse.json(
        { error: 'Tutti i campi obbligatori devono essere compilati' },
        { status: 400 }
      );
    }

    const result = await query(
      `INSERT INTO appuntamenti (persona_id, sede_id, data, ora_inizio, ora_fine, cliente, note, highlight, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())
       RETURNING *`,
      [persona_id, sede_id, data, ora_inizio, ora_fine, cliente || null, note || null, highlight || null]
    );

    if (result.rows && result.rows[0]) {
      const normalized = {
        ...result.rows[0],
        data: result.rows[0].data instanceof Date
          ? format(result.rows[0].data, 'yyyy-MM-dd')
          : (typeof result.rows[0].data === 'string'
            ? result.rows[0].data.split('T')[0]
            : result.rows[0].data),
        ora_inizio: typeof result.rows[0].ora_inizio === 'string'
          ? result.rows[0].ora_inizio.substring(0, 5)
          : result.rows[0].ora_inizio,
        ora_fine: typeof result.rows[0].ora_fine === 'string'
          ? result.rows[0].ora_fine.substring(0, 5)
          : result.rows[0].ora_fine,
      };

      // Log in cronologia (solo appuntamenti reali, non UFF CHIUSO)
      if ((cliente ?? '').trim().toUpperCase() !== 'UFF CHIUSO') {
        try {
          await query(
            `INSERT INTO activity_log (source, action, descrizione, dettagli) VALUES ($1, $2, $3, $4)`,
            [
              'AGENDA_730',
              'CREATE',
              `Nuovo appuntamento: ${cliente || '(nessun cliente)'} – ${data} ${ora_inizio.substring(0,5)}-${ora_fine.substring(0,5)}`,
              JSON.stringify({ persona_id, sede_id, data, ora_inizio: ora_inizio.substring(0,5), ora_fine: ora_fine.substring(0,5), cliente: cliente || null, note: note || null }),
            ]
          );
        } catch { /* log non bloccante */ }
      }

      broadcast730Update();
      return NextResponse.json(normalized, { status: 201 });
    }

    return NextResponse.json({ error: 'Errore creazione' }, { status: 500 });
  } catch (error) {
    console.error('Errore creazione appuntamento:', error);
    return NextResponse.json({ error: 'Errore creazione appuntamento' }, { status: 500 });
  }
}
