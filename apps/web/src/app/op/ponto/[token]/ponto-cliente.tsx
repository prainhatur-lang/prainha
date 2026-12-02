'use client';

// Ponto pelo celular: pega o GPS e uma selfie, calcula o descritor do rosto
// com o mesmo motor do tablet (face-api + wasm, /agente-release/facelib/) e
// manda pro servidor. A foto não sai do celular — só os 128 números.

import { useCallback, useEffect, useRef, useState } from 'react';
import { abrirCameraFrontal, pararStream, useCameraLigada } from '@/lib/camera-celular';

const FACELIB = '/agente-release/facelib/';

interface Estado {
  nome: string;
  temRosto: boolean;
  casas: { nome: string; raioM: number }[];
  batidas: { quando: string; tipo: string; casa: string | null; intervalo?: boolean }[];
}

type Geo = { lat: number; lng: number; precisao: number };

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
  interface Window {
    faceapi?: any;
  }
}

let motorPronto: Promise<any> | null = null;
function carregarMotor(): Promise<any> {
  if (motorPronto) return motorPronto;
  motorPronto = (async () => {
    if (!window.faceapi) {
      await new Promise<void>((ok, erro) => {
        const s = document.createElement('script');
        s.src = FACELIB + 'face-api.js';
        s.onload = () => ok();
        s.onerror = () => erro(new Error('não carregou o reconhecimento facial'));
        document.head.appendChild(s);
      });
    }
    const faceapi = window.faceapi;
    let ok = false;
    try {
      try {
        faceapi.tf.env().set('WASM_HAS_MULTITHREAD_SUPPORT', false);
      } catch {}
      faceapi.tf.setWasmPaths(FACELIB);
      ok = await faceapi.tf.setBackend('wasm');
    } catch {}
    if (!ok) {
      try {
        await faceapi.tf.setBackend('cpu');
      } catch {}
    }
    await faceapi.tf.ready();
    await Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri(FACELIB + 'models'),
      faceapi.nets.faceLandmark68Net.loadFromUri(FACELIB + 'models'),
      faceapi.nets.faceRecognitionNet.loadFromUri(FACELIB + 'models'),
    ]);
    return faceapi;
  })();
  motorPronto.catch(() => {
    motorPronto = null;
  });
  return motorPronto;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

function pegarGps(): Promise<Geo> {
  return new Promise((ok, erro) => {
    if (!navigator.geolocation) return erro(new Error('Este celular não dá a localização.'));
    navigator.geolocation.getCurrentPosition(
      (p) => ok({ lat: p.coords.latitude, lng: p.coords.longitude, precisao: p.coords.accuracy }),
      (e) =>
        erro(
          new Error(
            e.code === 1
              ? 'Você não deixou o site ver a localização. Libere a localização pro navegador e tente de novo.'
              : 'Não consegui a localização. Ligue o GPS (localização precisa) e tente de novo.',
          ),
        ),
      { enableHighAccuracy: true, timeout: 25000, maximumAge: 0 },
    );
  });
}

function hora(iso: string) {
  return new Date(iso).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
}

export function PontoCelularCliente({ token }: { token: string }) {
  const [estado, setEstado] = useState<Estado | null>(null);
  const [erroLink, setErroLink] = useState<string | null>(null);
  const [fase, setFase] = useState<'inicio' | 'camera' | 'enviando'>('inicio');
  const [aviso, setAviso] = useState<{ ok: boolean; texto: string } | null>(null);
  // Resultado em tela cheia (03/11/2026): verde ✓ batido, vermelho ✗ bata de novo.
  // pendente (02/12/2026): batida aceita FORA da escala — tela vermelha de
  // atenção, sem "bata de novo", pedindo pra avisar o gerente.
  const [telaCheia, setTelaCheia] = useState<{ ok: boolean; titulo: string; linha: string; pendente?: string } | null>(null);
  const [status, setStatus] = useState('');
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const camera = useCameraLigada(fase !== 'inicio', video, stream);
  const gps = useRef<Promise<Geo> | null>(null);
  // Intervalo (descanso) não cobra a área; entrada/saída do dia continuam cobrando.
  const modo = useRef<'sair' | 'voltar' | null>(null);

  const carregar = useCallback(async () => {
    const r = await fetch(`/api/ponto-celular?token=${encodeURIComponent(token)}`, { cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) {
      setErroLink(j.erro ?? 'Link inválido.');
      return;
    }
    setEstado(j);
  }, [token]);

  useEffect(() => {
    carregar();
    // Começa a baixar o motor do rosto já (≈ 8 MB, fica no cache depois).
    carregarMotor().catch(() => {});
    return () => stream.current?.getTracks().forEach((t) => t.stop());
  }, [carregar]);

  // Tela aberta há tempo fica velha: o gerente pode ter lançado uma batida à
  // mão (correção) e o botão continuava "Bater entrada" (Roberto, 29/10).
  // Recarrega ao voltar pra aba e a cada 30 s. O tipo gravado quem decide é
  // o servidor; isto só deixa o botão igual ao que vai ser gravado.
  useEffect(() => {
    const aoVoltar = () => {
      if (document.visibilityState === 'visible') carregar().catch(() => {});
    };
    document.addEventListener('visibilitychange', aoVoltar);
    window.addEventListener('focus', aoVoltar);
    const t = window.setInterval(aoVoltar, 30_000);
    return () => {
      document.removeEventListener('visibilitychange', aoVoltar);
      window.removeEventListener('focus', aoVoltar);
      window.clearInterval(t);
    };
  }, [carregar]);

  function pararCamera() {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
  }

  useEffect(() => {
    if (!telaCheia) return;
    const t = setTimeout(() => setTelaCheia(null), telaCheia.pendente ? 15000 : telaCheia.ok ? 4000 : 6000);
    return () => clearTimeout(t);
  }, [telaCheia]);

  async function abrirCamera(m: 'sair' | 'voltar' | null = null) {
    modo.current = m;
    setAviso(null);
    carregar().catch(() => {});
    setStatus('Pegando a localização…');
    gps.current = pegarGps();
    gps.current.catch(() => {});
    try {
      pararStream(stream.current);
      stream.current = await abrirCameraFrontal();
      // o vídeo liga no useCameraLigada, depois do <video> montado (iPhone ficava preto)
      setFase('camera');
      setStatus('Olhe de frente pra câmera e toque em “Bater ponto”.');
    } catch {
      setStatus('');
      setAviso({ ok: false, texto: 'Não consegui abrir a câmera. Libere a câmera pro navegador e tente de novo.' });
    }
  }

  async function bater() {
    if (!video.current) return;
    setFase('enviando');
    setAviso(null);
    try {
      setStatus('Conferindo o rosto…');
      const faceapi = await carregarMotor();
      let det = null;
      for (let i = 0; i < 6 && !det; i++) {
        det = await faceapi
          .detectSingleFace(video.current, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 }))
          .withFaceLandmarks()
          .withFaceDescriptor();
        if (!det) await new Promise((r) => setTimeout(r, 300));
      }
      if (!det) {
        setFase('camera');
        setStatus('');
        setAviso({ ok: false, texto: 'Não achei seu rosto. Fique de frente, com luz no rosto, e tente de novo.' });
        return;
      }
      // Selfie pequena pro gerente conferir quem bateu (não decide nada aqui).
      let selfie: string | undefined;
      try {
        const v = video.current;
        if (v && v.videoWidth) {
          const w = 320;
          const h = Math.round((v.videoHeight / v.videoWidth) * w);
          const cv = document.createElement('canvas');
          cv.width = w;
          cv.height = h;
          const ctx = cv.getContext('2d');
          if (ctx) {
            // espelhada, igual a pessoa vê na tela
            ctx.translate(w, 0);
            ctx.scale(-1, 1);
            ctx.drawImage(v, 0, 0, w, h);
            selfie = cv.toDataURL('image/jpeg', 0.7);
          }
        }
      } catch {
        selfie = undefined;
      }
      setStatus('Conferindo a localização…');
      const g = await gps.current!;
      setStatus('Enviando…');
      const r = await fetch('/api/ponto-celular', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, lat: g.lat, lng: g.lng, precisao: g.precisao, descriptor: Array.from(det.descriptor as Float32Array), selfie, ...(modo.current ? { intervalo: modo.current } : {}) }),
      });
      const j = await r.json().catch(() => ({}));
      pararCamera();
      setFase('inicio');
      setStatus('');
      if (j.ok) {
        const rot =
          j.intervalo === 'sair' ? 'Saída pro intervalo' : j.intervalo === 'voltar' ? 'Volta do intervalo' : j.tipo === 'entrada' ? 'Entrada' : 'Saída';
        const pend = j.pendente as { motivo: string; horaEscala: string | null; minutos: number | null } | undefined;
        if (pend) {
          const min = pend.minutos ?? 0;
          const quanto = min >= 60 ? `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}` : `${min} min`;
          const porque =
            pend.motivo === 'folga'
              ? 'Hoje é sua FOLGA na escala.'
              : pend.motivo === 'cedo'
                ? `Você chegou ${quanto} ANTES da escala (${pend.horaEscala}).`
                : `Você chegou ${quanto} DEPOIS da escala (${pend.horaEscala}).`;
          setAviso({ ok: false, texto: `${rot} registrada às ${hora(j.quando)} — ${j.casa}, FORA DA ESCALA. ${porque} Falta a liberação do gerente: avise o gerente.` });
          setTelaCheia({ ok: false, titulo: 'Atenção: fora da escala', linha: `${rot} registrada às ${hora(j.quando)}. ${porque}`, pendente: 'Falta a liberação do gerente. Avise o gerente AGORA.' });
        } else {
          setAviso({ ok: true, texto: `${rot} registrada às ${hora(j.quando)} — ${j.casa}.` });
          setTelaCheia({ ok: true, titulo: 'Ponto batido com sucesso', linha: `${rot} às ${hora(j.quando)}` });
        }
        carregar();
      } else {
        setAviso({ ok: false, texto: j.erro ?? 'Não deu certo. Tente de novo ou bata no tablet.' });
        setTelaCheia({ ok: false, titulo: 'Ponto NÃO registrado', linha: j.erro ?? 'Não deu certo.' });
      }
    } catch (e) {
      pararCamera();
      setFase('inicio');
      setStatus('');
      setAviso({ ok: false, texto: e instanceof Error ? e.message : 'Não deu certo. Tente de novo.' });
      setTelaCheia({ ok: false, titulo: 'Ponto NÃO registrado', linha: e instanceof Error ? e.message : 'Não deu certo.' });
    }
  }

  if (erroLink) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
        <p className="max-w-sm text-center text-slate-700">{erroLink}</p>
      </main>
    );
  }
  if (!estado) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
        <p className="text-slate-500">Carregando…</p>
      </main>
    );
  }

  const ultima = estado.batidas[estado.batidas.length - 1];
  const dentro = ultima?.tipo === 'entrada';
  const noIntervalo = ultima?.tipo === 'saida' && ultima.intervalo === true;

  return (
    <main className="min-h-screen bg-slate-50 px-4 py-6">
      {telaCheia && (
        <button
          type="button"
          onClick={() => setTelaCheia(null)}
          className={`fixed inset-0 z-50 flex flex-col items-center justify-center px-6 text-center text-white ${telaCheia.ok ? 'bg-green-700' : 'bg-red-700'}`}
        >
          <span className="text-[min(45vw,220px)] font-black leading-none">{telaCheia.pendente ? '⚠' : telaCheia.ok ? '✓' : '✗'}</span>
          <span className="mt-2 text-4xl font-black uppercase leading-tight">{telaCheia.titulo}</span>
          <span className="mt-4 text-2xl font-bold">{telaCheia.linha}</span>
          {telaCheia.pendente && (
            <span className="mt-5 rounded-xl bg-white px-4 py-3 text-2xl font-black uppercase leading-tight text-red-700">{telaCheia.pendente}</span>
          )}
          {!telaCheia.ok && !telaCheia.pendente && <span className="mt-3 text-xl font-semibold opacity-90">Bata o ponto novamente.</span>}
          <span className="absolute bottom-6 text-sm opacity-70">toque pra fechar</span>
        </button>
      )}
      <div className="mx-auto max-w-sm space-y-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Olá, {estado.nome}</h1>
          <p className="text-sm text-slate-600">
            Ponto pelo celular — entrada e saída só valem dentro da casa
            {estado.casas.length > 0 && ` (${estado.casas.map((c) => c.nome).join(', ')})`}. O intervalo vale de qualquer lugar.
          </p>
        </div>

        {!estado.temRosto && (
          <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
            Seu rosto ainda não está cadastrado. Bata uma vez no tablet da casa pra cadastrar — depois o celular funciona.
          </p>
        )}
        {estado.casas.length === 0 && (
          <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
            A sua casa ainda não ligou o ponto pelo celular. Bata no tablet.
          </p>
        )}

        <div className="rounded-lg border border-slate-200 bg-white p-3 text-sm">
          <div className="font-medium text-slate-700">Hoje</div>
          {estado.batidas.length === 0 ? (
            <p className="text-slate-500">Nenhuma batida ainda.</p>
          ) : (
            <ul className="mt-1 space-y-0.5">
              {estado.batidas.map((b, i) => (
                <li key={i} className="flex justify-between">
                  <span>
                    {b.intervalo
                      ? b.tipo === 'entrada'
                        ? 'Volta do intervalo'
                        : 'Saída p/ intervalo'
                      : b.tipo === 'entrada'
                        ? 'Entrada'
                        : 'Saída'}
                  </span>
                  <span className="font-mono">
                    {hora(b.quando)}
                    {b.casa ? ` · ${b.casa}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {aviso && (
          <p className={`rounded-md px-3 py-3 text-sm font-medium ${aviso.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800'}`}>
            {aviso.texto}
          </p>
        )}

        {fase !== 'inicio' && (
          <div className="overflow-hidden rounded-lg bg-black">
            <video ref={video} playsInline muted autoPlay className="w-full -scale-x-100" />
          </div>
        )}
        {fase === 'camera' && camera.preta && (
          <div className="rounded-md bg-amber-50 px-3 py-3 text-sm text-amber-800">
            A câmera ficou preta.{' '}
            <button type="button" onClick={() => camera.tentarDeNovo()} className="font-semibold underline">
              🔄 Tentar de novo
            </button>
          </div>
        )}
        {status && <p className="text-center text-sm text-slate-600">{status}</p>}

        {fase === 'inicio' && noIntervalo && (
          <button
            type="button"
            onClick={() => abrirCamera('voltar')}
            className="w-full rounded-lg bg-emerald-600 py-4 text-lg font-semibold text-white active:bg-emerald-700"
          >
            Voltar do intervalo
          </button>
        )}
        {fase === 'inicio' && (
          <button
            type="button"
            onClick={() => abrirCamera(null)}
            className="w-full rounded-lg bg-blue-600 py-4 text-lg font-semibold text-white active:bg-blue-700"
          >
            {dentro ? 'Bater saída' : 'Bater entrada'}
          </button>
        )}
        {fase === 'inicio' && dentro && (
          <button
            type="button"
            onClick={() => abrirCamera('sair')}
            className="w-full rounded-lg border border-amber-400 bg-amber-50 py-3 text-base font-semibold text-amber-800 active:bg-amber-100"
          >
            Sair pro intervalo
          </button>
        )}
        {fase === 'camera' && (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                pararCamera();
                setFase('inicio');
                setStatus('');
              }}
              className="flex-1 rounded-lg border border-slate-300 bg-white py-4 text-slate-700"
            >
              Cancelar
            </button>
            <button type="button" onClick={bater} className="flex-[2] rounded-lg bg-blue-600 py-4 text-lg font-semibold text-white active:bg-blue-700">
              Bater ponto
            </button>
          </div>
        )}

        <p className="text-center text-xs text-slate-400">
          A selfie não é guardada: o celular manda só a conferência do rosto e a localização.
        </p>
      </div>
    </main>
  );
}
