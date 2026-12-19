export const MESSAGES = {
  IMPORT_ERROR: "Error importing words. Please check the file format.",
  IMPORT_SUCCESS: "Words imported successfully!",
};


export const importWords = async (file, currentLang, currentLangData) => {
  try {
    const text = await file.text();
    const importData = JSON.parse(text);

    if (!importData.words || typeof importData.words !== 'object') {
      throw new Error('Invalid file format');
    }

    // Merge imported words with existing words
    const updatedData = {
      ...currentLangData,
      words: {
        ...importData.words,
        ...currentLangData.words,
      },
      settings: {
        ...importData.settings,
        ...currentLangData.settings,
      },
    };

    await browser.storage.local.set({ [currentLang]: updatedData });
    alert(MESSAGES.IMPORT_SUCCESS);
    return updatedData;
  } catch (error) {
    console.error('Import error:', error);
    alert(MESSAGES.IMPORT_ERROR);
    return null;
  }
};

document.addEventListener('DOMContentLoaded', () => {
  const fileInput = document.getElementById('importFile');
  
  fileInput?.addEventListener('change', async (e) => {
    if (e.target.files.length > 0) {
      const data = await browser.storage.local.get('lastLanguage');
      const currentLang = data.lastLanguage || 'ja';
      const currentLangData = await browser.storage.local.get(currentLang);
      
      const updatedData = await importWords(e.target.files[0], currentLang, currentLangData[currentLang] || {});
      if (updatedData) {
        window.close();
      }
      e.target.value = ''; // Reset file input
    }
  });
}); 