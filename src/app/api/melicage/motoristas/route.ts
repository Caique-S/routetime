import { NextRequest, NextResponse } from "next/server";
import { getDatabase } from "@/app/lib/mongodb";
import { dbFirestore, FIRESTORE_COLLECTION } from "@/app/lib/firebaseAdmin";
import { criarIntervaloDia } from "@/app/lib/utils/dateUtils";

const TZ = "America/Sao_Paulo";

// Normaliza nome para comparação (remove acentos, espaços, case-insensitive)
function normalizarNome(nome: string | undefined | null): string {
  if (!nome) return "";
  return String(nome)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, "")
    .trim();
}

// Busca o veiculoTracao (placa) e motoristaId no último upload do dia,
// cruzando por nome do transportador + destino.
async function buscarVeiculoTracaoDoUpload(db: any, nome: string, destino: string) {
  try {
    const hoje = new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
    const { start, end } = criarIntervaloDia(hoje);

    const uploadsCollection = db.collection("uploads_atribuicao");
    const lastUpload = await uploadsCollection
      .find({ uploadDate: { $gte: start, $lte: end } })
      .sort({ uploadDate: -1 })
      .limit(1)
      .toArray();

    if (lastUpload.length === 0) return { veiculoTracao: undefined, motoristaId: undefined };

    const uploadData: any[] = lastUpload[0].data ?? [];
    const nomeNorm = normalizarNome(nome);
    const destinoNorm = String(destino ?? "").trim().toUpperCase();

    const registro = uploadData.find((item: any) => {
      const nomeCSV = item["Nome do transportador 1"];
      if (!nomeCSV) return false;
      if (normalizarNome(nomeCSV) !== nomeNorm) return false;
      const destinoCSV = String(item["Destino"] ?? "").trim().toUpperCase();
      return destinoCSV === destinoNorm;
    });

    if (!registro) return { veiculoTracao: undefined, motoristaId: undefined };

    const veiculoTracao = String(registro["Veículo de tração"] ?? "").trim() || undefined;
    const facility = String(registro["Facility"] ?? "").trim();
    const travelId = String(registro["Travel ID"] ?? "").trim();
    const motoristaId = `${destinoNorm}_${facility}_${nomeNorm}_${travelId}`;

    return { veiculoTracao, motoristaId };
  } catch (err) {
    console.warn("[motoristas/route] Falha ao buscar veiculoTracao do upload:", err);
    return { veiculoTracao: undefined, motoristaId: undefined };
  }
}

export async function GET(request: NextRequest) {
  console.log("[API] GET /motoristas");
  try {
    const { searchParams } = new URL(request.url);
    const tipo = searchParams.get("tipo");
    const dataParam = searchParams.get("data"); // YYYY-MM-DD

    const db = await getDatabase();
    const collection = db.collection("melicages_motoristas");

    // Monta o filtro
    const filter: any = {};
    if (tipo) filter.tipo = tipo;

    if (dataParam) {
      const [year, month, day] = dataParam.split('-').map(Number);
      if (!isNaN(year) && !isNaN(month) && !isNaN(day)) {
        // Início do dia em Brasília (UTC-3) = UTC 03:00
        const start = new Date(Date.UTC(year, month - 1, day, 3, 0, 0, 0));
        // Fim do dia em Brasília = UTC 02:59:59.999 do dia seguinte
        const end = new Date(Date.UTC(year, month - 1, day + 1, 2, 59, 59, 999));
        filter.timestampChegada = { $gte: start, $lte: end };
      }
    }

    const motoristas = await collection
      .find(filter)
      .sort({ timestampChegada: -1 })
      .toArray();

    const data = motoristas.map(({ _id, ...rest }) => ({
      id: _id.toString(),
      ...rest,
    }));

    return NextResponse.json({ success: true, data });
  } catch (error: any) {
    console.error("[API] GET /motoristas error:", error);
    return NextResponse.json(
      { success: false, erro: "Erro interno" },
      { status: 500 }
    );
  }
}


export async function POST(request: NextRequest) {
  console.log("[API] POST /motoristas");
  try {
    const db = await getDatabase();
    const { cpf, retorno, destino, status: statusBody } = await request.json();

    if (!cpf) {
      return NextResponse.json(
        { success: false, erro: "CPF é obrigatório" },
        { status: 400 },
      );
    }

    const cadastro = await db
      .collection("melicages_motoristas_cadastro")
      .findOne({ cpf });

    if (!cadastro) {
      return NextResponse.json(
        { success: false, erro: "CPF não encontrado no cadastro" },
        { status: 404 },
      );
    }

    const ativo = await db.collection("melicages_motoristas").findOne({
      cpf,
      status: { $in: ["em_fila", "descarregando"] },
    });

    if (ativo) {
      return NextResponse.json(
        { success: false, erro: "Motorista já está na fila ou descarregando" },
        { status: 409 },
      );
    }

    const agora = new Date();
    const dataChegada = agora.toLocaleDateString("pt-BR", { timeZone: TZ });
    const horaChegada = agora.toLocaleTimeString("pt-BR", { timeZone: TZ });

    const motoristaBase = {
      cpf:                 cadastro.cpf,
      nome:                cadastro.nome,
      chave_identificacao: cadastro.chave_identificacao,
      destino:             destino || cadastro.destino_xpt || "",
      retorno:             retorno || "",
      status:              statusBody || "em_fila",
      tipo:                'gaiolas',
      dataChegada,
      horaChegada,
      timestampChegada:           agora,
      tempoFila:                  0,
      tempoDescarga:              0,
      timestampInicioDescarga:    null,
      timestampFimDescarga:       null,
      doca:                       null,
      docaNotifiedAt:             null,
      gaiolas:                    null,
      palets:                     null,
      mangas:                     null,
      veiculoTracao:              undefined,
      motoristaId:                undefined,
    };

    // Cruza com o último upload do dia para buscar a placa do veículo (veiculoTracao)
    const { veiculoTracao, motoristaId } = await buscarVeiculoTracaoDoUpload(
      db,
      motoristaBase.nome,
      motoristaBase.destino,
    );
    if (veiculoTracao) motoristaBase.veiculoTracao = veiculoTracao;
    if (motoristaId) motoristaBase.motoristaId = motoristaId;

    const result = await db
      .collection("melicages_motoristas")
      .insertOne(motoristaBase);

    const novoId = result.insertedId.toString();

    const firestoreData: Record<string, any> = {
      id:                       novoId,
      cpf:                      motoristaBase.cpf,
      nome:                     motoristaBase.nome,
      chave_identificacao:      motoristaBase.chave_identificacao,
      destino:                  motoristaBase.destino,
      retorno:                  motoristaBase.retorno,
      status:                   motoristaBase.status,
      tipo:                    'gaiolas',
      dataChegada:              motoristaBase.dataChegada,
      horaChegada:              motoristaBase.horaChegada,
      timestampChegada:         agora.toISOString(),
      tempoFila:                0,
      tempoDescarga:            0,
      timestampInicioDescarga:  null,
      timestampFimDescarga:     null,
      doca:                     null,
      docaNotifiedAt:           null,
      gaiolas:                  null,
      palets:                   null,
      mangas:                   null,
      veiculoTracao:            motoristaBase.veiculoTracao ?? null,
      motoristaId:              motoristaBase.motoristaId ?? null,
    };

    await dbFirestore
      .collection(FIRESTORE_COLLECTION)
      .doc(novoId)
      .set(firestoreData);

    console.log(`[API] Motorista registrado — id: ${novoId}, status: ${motoristaBase.status}`);

    return NextResponse.json(
      { success: true, data: firestoreData },
      { status: 201 },
    );
  } catch (error: any) {
    console.error("[API] POST /motoristas error:", error);
    return NextResponse.json(
      { success: false, erro: "Erro interno" },
      { status: 500 },
    );
  }
}