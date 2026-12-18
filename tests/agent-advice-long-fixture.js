// Entirely fictional field notes with realistic long-form sections and lengths.
export function makeLongSyntheticFields() {
    const sections = [
        '対象条件：架空の組付け試験では、工具の操作空間と部品の仮固定状態を作業開始前に確認する。',
        '確認方法：治具番号、測定器の校正状態、作業姿勢を記録し、未確認の寸法は確定値として扱わない。',
        '補足記録：狭い場所では担当者が実物の干渉を確認し、確認日時と適用範囲を作業票へ残す。',
        '変更履歴：試験班の架空メモを追記。別条件の記録と混ぜず、必要に応じて責任者へ照会する。'
    ];
    const target = Array.from({ length: 72 }, (_, i) => `${sections[i % sections.length]} 記録番号 ${String(i + 1).padStart(2, '0')}。`).join('\n');
    const neighbor = Array.from({ length: 76 }, (_, i) => `${sections[(i + 2) % sections.length]} 比較記録 ${String(i + 1).padStart(2, '0')}。`).join('\n');
    const note = Array.from({ length: 24 }, (_, i) => `補足 ${i + 1}：${sections[(i + 1) % sections.length]}`).join('\n');
    return { target, neighbor, note };
}
