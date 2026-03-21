FROM python:3.12-slim

# HF Spaces runs containers as user ID 1000
RUN useradd -m -u 1000 appuser

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY main.py config.json ./
COPY server/ server/
COPY monitor/ monitor/
COPY scanner/ scanner/

RUN chown -R appuser:appuser /app

ENV PYTHONUNBUFFERED=1
ENV PORT=7860

EXPOSE 7860

USER appuser

CMD ["python", "main.py"]
