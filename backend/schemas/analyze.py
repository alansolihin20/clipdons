from typing import List, Literal, Optional, Union
from pydantic import BaseModel, Field

class ClipStoryStage(BaseModel):
    order: int = Field(description="Stage order: 1, 2, or 3")
    role: str = Field(description="Stage role: 'Hook (Klimaks/Pancingan)', 'Konteks & Konflik (Alur Tetapi/Oleh Karena Itu)', or 'Resolusi / Jawaban Akhir'")
    start_time: float = Field(description="Stage start timestamp in seconds")
    end_time: float = Field(description="Stage end timestamp in seconds")
    transcript_excerpt: str = Field(default="", description="Verbatim excerpt from this stage")

class ClipVisualDirective(BaseModel):
    relative_timestamp: str = Field(description="Relative timestamp inside the clip, e.g. '00:00 - 00:05' or '00:15'")
    action: str = Field(description="Specific visual cue (on-screen hook title for first 5s, 105% slow zoom, or B-roll / camera cut)")

class ViralClip(BaseModel):
    goal_time: Optional[float] = None
    goal_id: Optional[str] = None
    replay_start: Optional[float] = None
    replay_end: Optional[float] = None
    replay_included: Optional[bool] = None
    detection_evidence: Optional[str] = None
    title: str = Field(description="Punchy on-screen hook title, MAX 5 words triggering curiosity for first 5s. NEVER use first-person pronouns ('I', 'me', 'my', 'saya', 'aku'). Attribute to the speaker/host by name, role, or use objective framing.")
    start_time: float = Field(description="Clip start in seconds, aligned to a sentence boundary")
    end_time: float = Field(description="Clip end in seconds, aligned to a sentence boundary")
    hook_time: float = Field(description="Absolute timestamp in seconds from video start where the potential hook occurs inside this clip range (must be >= start_time and <= end_time)")
    hook_reorder_start: Optional[float] = Field(default=None, description="Optional climax slice start timestamp (seconds) if the most shocking/emotional moment appears mid/late clip and should be spliced to 0:00-0:03 first")
    hook_reorder_end: Optional[float] = Field(default=None, description="Optional climax slice end timestamp (seconds, ~2.5-4.0s after hook_reorder_start) spliced to first 3 seconds before playing start_time..end_time")
    virality_score: int = Field(description="Virality score 1-100 based on emotional intensity, conflict, and curiosity gap")
    key_quotes: List[str] = Field(description="1-2 key quotes from the clip")
    transcript: str = Field(description="Spoken text of the clip")
    title_suggestion: str = Field(default="", description="Max 5-word curiosity-provoking on-screen hook title for first 5 seconds. NEVER use first-person pronouns.")
    caption_suggestion: str = Field(default="", description="Short natural caption without cheesy hype language, ending with one dilemma question to spark comments.")
    hashtag_suggestion: str = Field(default="", description="Relevant hashtags suggestion (e.g. #hashtag1 #hashtag2)")
    hook_variations: Optional[List[str]] = Field(default_factory=list, description="3 punchy viral opening hooks (Curiosity, Bold/Controversial, Storytelling)")
    story_structure: Optional[List[ClipStoryStage]] = Field(default_factory=list, description="3-part Open-Loop structure: [1] Hook (Klimaks/Pancingan), [2] Konteks & Konflik (Tetapi/Oleh Karena Itu), [3] Resolusi / Jawaban Akhir")
    visual_instructions: Optional[List[ClipVisualDirective]] = Field(default_factory=list, description="Relative timestamp editing/visual instructions (e.g. 00:00-00:05 hook title + 105% slow zoom, 00:15 B-roll/cut)")

class ViralClipGemini(BaseModel):
    title: str = Field(description="Curiosity-provoking on-screen hook title, STRICTLY MAX 5 WORDS for first 5 seconds, in the EXACT SAME LANGUAGE as the video transcript (STRICT ZERO-TRANSLATION RULE). NEVER use first-person pronouns ('I', 'me', 'my', 'myself', 'aku', 'saya'). Attribute to speaker or use objective framing.")
    start_time: float = Field(description="Clip start in seconds, aligned to a sentence boundary")
    end_time: float = Field(description="Clip end in seconds, aligned to a sentence boundary")
    hook_time: float = Field(description="Absolute timestamp in seconds from video start where the shocking/emotional climax or hook occurs (must be >= start_time and <= end_time)")
    hook_reorder_start: Optional[float] = Field(default=None, description="If the strongest climax/shocking quote occurs >6s after start_time, put that climax sentence start (in seconds) here so it is re-ordered to the FIRST ~3 seconds as a hook; otherwise null.")
    hook_reorder_end: Optional[float] = Field(default=None, description="If hook_reorder_start is set, put climax sentence end (2.5s to 4.5s longer than hook_reorder_start) here; otherwise null.")
    virality_score: int = Field(description="Virality score 1-100 based on conflict strength, curiosity gap, and emotion")
    key_quotes: List[str] = Field(description="1-2 verbatim quotes directly spoken in the clip, in the original language without translation")
    title_suggestion: str = Field(default="", description="Max 5-word curiosity on-screen hook title for first 5s in EXACT SAME LANGUAGE. NEVER use first-person ('I', 'me', 'my', 'saya', 'aku').")
    caption_suggestion: str = Field(default="", description="Short, natural, non-cringe caption in EXACT SAME LANGUAGE ending with ONE dilemma question to drive comments.")
    hashtag_suggestion: str = Field(default="", description="Relevant hashtags in EXACT SAME LANGUAGE (e.g. #hashtag1 #hashtag2)")
    hook_variations: Optional[List[str]] = Field(default_factory=list, description="Exactly 3 punchy opening hooks (under 10 words each) in the video's language: [1] Open-Loop Curiosity, [2] Bold/Controversial, [3] Conflict/Story")
    story_structure: List[ClipStoryStage] = Field(default_factory=list, description="3 stages in the video's language: [1] Hook (Klimaks/Pancingan), [2] Konteks & Konflik (Alur Tetapi/Oleh Karena Itu), [3] Resolusi / Jawaban Akhir (within final 10s)")
    visual_instructions: List[ClipVisualDirective] = Field(default_factory=list, description="At least 2 AI visual cues with relative_timestamp: 00:00 - 00:05 hook title + 105% subtle zoom, and mid-clip visual pattern-interrupt cue")

class VideoAnalysis(BaseModel):
    summary: str = Field(description="1-2 sentence video summary in the EXACT SAME LANGUAGE as the video transcript (STRICT ZERO-TRANSLATION RULE: English stays English, Indonesian stays Indonesian, Spanish stays Spanish), followed by 2-4 relevant hashtags")
    clips: List[ViralClipGemini] = Field(description="List of viral clip candidates, sorted by virality_score desc")

class AnalyzeRequest(BaseModel):
    provider: Literal['gemini', 'chatgpt'] = 'gemini'
    chatgpt_account_id: Optional[str] = None
    analysis_mode: Literal['regular', 'football', 'gaming'] = 'regular'
    football_versions: Literal[1, 2] = 1
    url: str = Field(..., description="YouTube video URL")
    duration: str = Field("30s", description="Target clip duration: '15s', '30s', '60s', or 'auto'")
    api_key: Optional[str] = Field(None, description="Optional custom Gemini API key provided by the user")
    model: Optional[str] = Field("gemini-3.8-flash", description="Preferred Gemini model name")
    custom_prompt: Optional[str] = Field(None, description="Optional custom focus prompt for clips search")
    range_start: Optional[float] = Field(None, description="Search range start in seconds")
    range_end: Optional[float] = Field(None, description="Search range end in seconds")
    subtitles: Optional[str] = Field(None, description="Optional manual subtitles text (SRT or TXT)")
    subtitles_filename: Optional[str] = Field(None, description="Optional manual subtitles filename")
    target_clip_count: Optional[Union[int, str]] = Field(None, description="Optional target number of clips or 'auto'")
    proxy: Optional[str] = Field(None, description="Optional custom proxy URL")
    cookies: Optional[str] = Field(None, description="Optional user YouTube cookies from browser LocalStorage")
    transcript_language: Optional[str] = Field("id", description="Target transcript language for YouTube auto transcripts: 'id' or 'en'")

class HeatmapPoint(BaseModel):
    start_time: float
    end_time: float
    value: float

class TranscriptLine(BaseModel):
    start: float
    end: float
    text: str
    engagement: Optional[float] = None

class FootballHighlight(BaseModel):
    title: str
    duration: float
    segments: List[ViralClip]


class FootballPlanRequest(BaseModel):
    clips: List[ViralClip]
    versions: Literal[1, 2] = 1


class AnalyzeResponse(BaseModel):
    football_highlights: List[FootballHighlight] = Field(default_factory=list)
    analysis_mode: Literal['regular', 'football', 'gaming'] = 'regular'
    football_versions: Literal[1, 2] = 1
    video_id: str
    title: str
    channel: Optional[str] = None
    duration: float
    heatmap: List[HeatmapPoint]
    summary: str
    clips: List[ViralClip]
    transcript: Optional[List[TranscriptLine]] = None
    model: Optional[str] = None
    video_url: Optional[str] = None
    source_type: Optional[str] = "youtube"
