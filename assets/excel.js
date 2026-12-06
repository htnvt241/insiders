// 匯出 Excel（使用 SheetJS，在瀏覽器直接產生 .xlsx 檔下載）
window.ExcelExport = {
  // rows: 二維陣列（第一列為標題）；widths: 每欄寬度（字元數）
  download(filename, sheets) {
    const wb = XLSX.utils.book_new();
    for (const s of sheets) {
      const ws = XLSX.utils.aoa_to_sheet(s.rows);
      if (s.widths) ws["!cols"] = s.widths.map((w) => ({ wch: w }));
      if (s.merges) ws["!merges"] = s.merges;
      // 超連結
      (s.links || []).forEach(([r, c, url]) => {
        const ref = XLSX.utils.encode_cell({ r, c });
        if (ws[ref]) ws[ref].l = { Target: url };
      });
      XLSX.utils.book_append_sheet(wb, ws, s.name.slice(0, 31));
    }
    XLSX.writeFile(wb, filename);
  },

  stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
  },
};
