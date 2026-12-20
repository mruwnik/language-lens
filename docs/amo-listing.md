# Language Lens

Transform your daily browsing into a language learning experience! Language Lens replaces words on webpages with their foreign equivalents, helping you learn naturally as you read.

## How It Works

1. **Setup an AI Language Model** - Choose your language model and API key - this is needed to translate sentences properly
2. **Choose Your Language** - Select which language you want to learn
3. **Browse Normally** - Read as usual; on a new site with articles, say Yes once to turn it on there
4. **Learn Naturally** - Some words will be replaced with their foreign equivalents
5. **Hover to Learn** - Mouse over any translated word to see its meaning
6. **Automatic new words addition** - New words are added to your vocabulary based on your knowledge

## Features

• **Smart Word Selection** - Gradually introduces new words based on your knowledge  
• **Instant Translations** - Hover over any translated text to see its original meaning  
• **Progress Tracking** - Automatically tracks which words you know well  
• **Fast & Light** - Minimal impact on your browsing experience  

## Setup Instructions

1. **Install the Extension**
   - Click "Add to Firefox" and grant the necessary permissions
   - The Language Lens icon will appear in your browser toolbar

2. **Configure Language Model**
   - Click the Language Lens icon to open settings
   - Under "LLM Settings", choose your preferred provider:
     - OpenAI (GPT models)
     - Anthropic (Claude)
     - Google (Gemini)
     - OpenWebUI (for local models)
   - Enter your API key for the chosen provider
   - Select your preferred model

3. **Choose Learning Language**
   - Select your target language from the dropdown
   - Available languages include Japanese, Chinese, Korean, Spanish, French, German, Polish, Welsh, and Latin

4. **Choose Where It Runs**
   - At first it runs only on lesswrong.com. On other sites with articles to read, it asks once: "Language Lens on this site?" Nothing is sent from a site before you say Yes.
   - Switch the current site on or off from the popup, or edit the list under "Domain Filtering"
   - Mail, chat, banking, password managers, cloud consoles, sign-in pages and similar sensitive sites are always skipped unless you list that exact site
   - Prefer a blocklist? Switch the mode, and it runs everywhere except the sites you list

5. **Optional: Sync With Your Own Server**
   - If you run a learn server, log in to it under "Sync" to share your vocabulary and review schedules across browsers

## Using the Extension

1. **Managing Your Vocabulary**
   - Add new words manually using the "Add New Word" form
   - Use "Suggest Related Words" to get AI-powered word suggestions
   - Search your vocabulary using the search bar
   - Remove words by clicking the × button
   - For Japanese: toggle kanji display for individual words

2. **Reading Webpages**
   - Browse websites normally
   - Some English words will be replaced with their foreign equivalents
   - Hover over translated words to see:
     - Original sentence
     - A list of translated words
   - Click the 🔊 icon to hear the pronunciation

3. **Track Your Usage**
   - View token usage under "Token Usage"
   - Set daily and monthly token limits

## Privacy & Data Usage

• On sites where it is on, sentences containing your vocabulary words go to the LLM provider you chose, with those words' entries. Nothing else from the page is sent: no URLs, form fields, code or hidden text.
• Your API key goes only to its own provider, and is kept where web pages' scripts can't read it
• If you turn on sync, your vocabulary and learning events (which words were shown, hovered or graded, and when) go to your own server. Page text never does.
• Nothing goes anywhere else: no analytics, no tracking
• Word lists, settings, token usage and a 5-day cache of rewritten sentences are stored in your browser

Full details: PRIVACY.md in the repository.
