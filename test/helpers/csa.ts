/** CSA protocol fixtures shared by unit and end-to-end tests. */

export type SummaryOptions = {
  gameId?: string;
  yourTurn?: "+" | "-";
  totalTime?: number;
  increment?: number;
  byoyomi?: number;
  /** Lines replacing the standard `BEGIN Time` block. */
  timeLines?: string[];
  /** Extra lines inside the Position block, after the side to move. */
  positionMoves?: string[];
};

const BOARD = [
  "P1-KY-KE-GI-KI-OU-KI-GI-KE-KY",
  "P2 * -HI *  *  *  *  * -KA * ",
  "P3-FU-FU-FU-FU-FU-FU-FU-FU-FU",
  "P4 *  *  *  *  *  *  *  *  * ",
  "P5 *  *  *  *  *  *  *  *  * ",
  "P6 *  *  *  *  *  *  *  *  * ",
  "P7+FU+FU+FU+FU+FU+FU+FU+FU+FU",
  "P8 * +KA *  *  *  *  * +HI * ",
  "P9+KY+KE+GI+KI+OU+KI+GI+KE+KY",
];

/** Lines of a floodgate-style Game_Summary, without line terminators. */
export function summaryLines(options: SummaryOptions = {}): string[] {
  const gameId = options.gameId ?? "wdoor+floodgate-300-10F+black+white+20261218093000";
  const timeLines = options.timeLines ?? [
    "BEGIN Time",
    "Time_Unit:1sec",
    `Total_Time:${options.totalTime ?? 300}`,
    `Byoyomi:${options.byoyomi ?? 0}`,
    `Increment:${options.increment ?? 10}`,
    "Least_Time_Per_Move:0",
    "END Time",
  ];
  return [
    "BEGIN Game_Summary",
    "Protocol_Version:1.2",
    "Protocol_Mode:Server",
    "Format:Shogi 1.0",
    "Declaration:Jishogi 1.1",
    `Game_ID:${gameId}`,
    "Name+:black",
    "Name-:white",
    `Your_Turn:${options.yourTurn ?? "+"}`,
    "Rematch_On_Draw:NO",
    "To_Move:+",
    "Max_Moves:256",
    ...timeLines,
    "BEGIN Position",
    ...BOARD,
    "+",
    ...(options.positionMoves ?? []),
    "END Position",
    "END Game_Summary",
  ];
}

export function summaryText(options: SummaryOptions = {}): string {
  return summaryLines(options).join("\n") + "\n";
}
